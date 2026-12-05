import * as crypto from 'crypto';
import { getQrVerificationSecret } from '../config/secrets';

function getCryptoKey(): Buffer {
    return crypto
        .createHash('sha256')
        .update(`ew_shiken_qr_v1:${getQrVerificationSecret()}`)
        .digest();
}

export type QrVerificationState = 'NOT_REQUIRED' | 'PENDING' | 'SCANNED' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

export const QR_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes lifecycle for hall queue verification

/**
 * Computes SHA-256 hex hash for safe DB storage and lookup of bearer/QR tokens.
 */
export function hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Generates a high-entropy 256-bit revocable bearer token for Invigilator Portal links.
 */
export function generateInvigilatorBearerToken(): {
    rawToken: string;
    tokenHash: string;
    tokenCiphertext: string;
} {
    const rawToken = `inv_${crypto.randomBytes(32).toString('base64url')}`;
    const tokenHash = hashToken(rawToken);
    const tokenCiphertext = encryptTokenForAdminCopy(rawToken);
    return { rawToken, tokenHash, tokenCiphertext };
}

/**
 * AES-256-GCM encrypts an invigilator bearer token so authenticated admins can copy
 * the active share link later without persisting plaintext bearer tokens in Supabase.
 */
export function encryptTokenForAdminCopy(rawToken: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getCryptoKey(), iv);
    const encrypted = Buffer.concat([cipher.update(rawToken, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

/**
 * Decrypts a stored invigilator token ciphertext for authenticated admin retrieval.
 */
export function decryptTokenForAdminCopy(ciphertext: string): string | null {
    try {
        const parts = String(ciphertext || '').split('.');
        if (parts.length !== 3) return null;
        const iv = Buffer.from(parts[0], 'base64url');
        const tag = Buffer.from(parts[1], 'base64url');
        const enc = Buffer.from(parts[2], 'base64url');
        const decipher = crypto.createDecipheriv('aes-256-gcm', getCryptoKey(), iv);
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([decipher.update(enc), decipher.final()]);
        return decrypted.toString('utf8');
    } catch {
        return null;
    }
}

/**
 * Generates a fresh random nonce for a QR verification record.
 */
export function generateQrNonce(): string {
    return crypto.randomBytes(16).toString('hex');
}

/**
 * Deterministically derives an opaque, non-PII HMAC-signed QR token from server secret + record metadata.
 * Allows recovery on reconnect while storing only token_hash + server-dependent nonce in the DB.
 */
export function deriveStudentQrToken(params: {
    verificationId: string;
    attemptId: string;
    examId: string;
    tokenNonce: string;
}): string {
    const mac = crypto
        .createHmac('sha256', getCryptoKey())
        .update(`qr:${params.verificationId}:${params.attemptId}:${params.examId}:${params.tokenNonce}`)
        .digest('base64url');
    return `ewq1.${params.verificationId}.${mac}`;
}

/**
 * Safely extracts verificationId from an opaque student QR payload without trusting it.
 */
export function parseStudentQrToken(rawQr: string | undefined | null): {
    verificationId: string;
    rawToken: string;
} | null {
    if (!rawQr || typeof rawQr !== 'string') return null;
    const trimmed = rawQr.trim();
    const parts = trimmed.split('.');
    if (parts.length !== 3 || parts[0] !== 'ewq1') return null;
    const verificationId = parts[1];
    const mac = parts[2];
    // Validate UUID shape + non-empty base64url MAC
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(verificationId)) {
        return null;
    }
    if (!mac || mac.length < 20) return null;
    return { verificationId, rawToken: trimmed };
}

/**
 * Constant-time verification of a presented QR token against stored hash and HMAC derivation.
 */
export function verifyPresentedQrToken(
    rawQr: string,
    record: {
        id: string;
        attempt_id: string;
        exam_id: string;
        token_hash: string;
        token_nonce: string;
    }
): boolean {
    const expectedToken = deriveStudentQrToken({
        verificationId: record.id,
        attemptId: record.attempt_id,
        examId: record.exam_id,
        tokenNonce: record.token_nonce,
    });
    const expectedHash = hashToken(expectedToken);
    const presentedHash = hashToken(rawQr.trim());

    const a = Buffer.from(presentedHash, 'hex');
    const b = Buffer.from(expectedHash, 'hex');
    const c = Buffer.from(String(record.token_hash || ''), 'hex');

    if (a.length !== b.length || a.length !== c.length) return false;
    return crypto.timingSafeEqual(a, b) && crypto.timingSafeEqual(a, c);
}

/**
 * Signs an attempt-scoped proof allowing a student socket/client to subscribe to its own QR updates.
 */
export function createSubscribeSignature(attemptId: string, verificationId: string): string {
    return crypto
        .createHmac('sha256', getCryptoKey())
        .update(`sub:${attemptId}:${verificationId}`)
        .digest('base64url');
}

/**
 * Constant-time verification of a student socket/status subscription proof.
 */
export function verifySubscribeSignature(
    attemptId: string,
    verificationId: string,
    signature: string | undefined | null
): boolean {
    if (!attemptId || !verificationId || !signature || typeof signature !== 'string') return false;
    const expected = createSubscribeSignature(attemptId, verificationId);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature.trim(), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

// ─── Lightweight Bounded In-Memory Rate Limiter ──────────────────────────────
interface RateBucket {
    count: number;
    resetAt: number;
}

const rateBuckets = new Map<string, RateBucket>();

export function checkRateLimit(key: string, maxRequests = 25, windowMs = 60_000): {
    allowed: boolean;
    retryAfterSeconds: number;
} {
    const now = Date.now();
    // Periodic pruning to prevent unbounded growth
    if (rateBuckets.size > 2000) {
        for (const [k, v] of rateBuckets) {
            if (v.resetAt <= now) rateBuckets.delete(k);
        }
    }

    const existing = rateBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
        rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
    }

    existing.count += 1;
    if (existing.count > maxRequests) {
        return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
    }

    return { allowed: true, retryAfterSeconds: 0 };
}

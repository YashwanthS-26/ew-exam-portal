import { Request, Response, NextFunction } from 'express';
import * as crypto from 'crypto';
import { supabase } from '../config/supabase';
import { validateAppVersion } from '../config/version';
import {
    emitQrStatusToAttempt,
    emitQrStatusToMonitor,
    isAttemptQrSocketConnected,
} from '../socket';
import {
    QR_TOKEN_TTL_MS,
    checkRateLimit,
    createSubscribeSignature,
    decryptTokenForAdminCopy,
    deriveStudentQrToken,
    generateInvigilatorBearerToken,
    generateQrNonce,
    hashToken,
    parseStudentQrToken,
    verifyPresentedQrToken,
    verifySubscribeSignature,
} from '../utils/qrVerification';

const getClientIp = (req: Request): string => {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length > 0) {
        return fwd.split(',')[0].trim();
    }
    return req.ip || req.socket?.remoteAddress || 'unknown';
};

// ─── MIDDLEWARE: Invigilator Bearer Token Auth ───────────────────────────────
export const invigilatorAuthMiddleware = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    const ip = getClientIp(req);
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Unauthorized: Invigilator access token required' });
        return;
    }

    const token = authHeader.slice(7).trim();
    if (!token || token.length < 20) {
        const limit = checkRateLimit(`inv_auth_fail:${ip}`, 20, 60_000);
        if (!limit.allowed) {
            res.status(429).json({
                error: `Too many invalid requests. Please wait ${limit.retryAfterSeconds}s and retry.`,
            });
            return;
        }
        res.status(401).json({ error: 'Unauthorized: Invalid invigilator access link' });
        return;
    }

    try {
        const tokenHash = hashToken(token);
        const { data: tokenRow, error: tokErr } = await supabase
            .from('invigilator_access_tokens')
            .select('id, exam_id, is_revoked, label, exam:exams(id, title, exam_code, status, qr_verification_enabled)')
            .eq('token_hash', tokenHash)
            .single();

        if (tokErr || !tokenRow || tokenRow.is_revoked) {
            const limit = checkRateLimit(`inv_auth_fail:${ip}`, 20, 60_000);
            if (!limit.allowed) {
                res.status(429).json({
                    error: `Too many invalid requests. Please wait ${limit.retryAfterSeconds}s and retry.`,
                });
                return;
            }
            res.status(401).json({ error: 'Invalid or revoked invigilator access link.' });
            return;
        }

        let exam = Array.isArray((tokenRow as any).exam) ? (tokenRow as any).exam[0] : (tokenRow as any).exam;
        if (!exam) {
            const { data: examData } = await supabase
                .from('exams')
                .select('id, title, exam_code, status, qr_verification_enabled')
                .eq('id', tokenRow.exam_id)
                .single();
            exam = examData;
        }

        if (!exam) {
            res.status(404).json({ error: 'Authorized examination not found.' });
            return;
        }

        if (!exam.qr_verification_enabled) {
            res.status(403).json({ error: 'QR verification is not enabled for this examination.' });
            return;
        }

        if (exam.status === 'DRAFT') {
            res.status(403).json({ error: 'This examination is still in draft and not yet published.' });
            return;
        }

        if (exam.status === 'ENDED') {
            res.status(403).json({ error: 'This examination has already ended.' });
            return;
        }

        (req as any).invigilatorSession = {
            tokenId: tokenRow.id,
            exam,
        };
        next();
    } catch (err) {
        console.error('[INVIGILATOR_AUTH] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── ADMIN: Get or lazily provision Invigilator Portal link ──────────────────
export const getInvigilatorLink = async (req: Request, res: Response) => {
    try {
        const examId = String(req.params.id);
        const autoCreate = req.query.create === '1' || req.query.create === 'true';

        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('id, title, exam_code, status, qr_verification_enabled')
            .eq('id', examId)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found' });
        }

        const { data: existingToken } = await supabase
            .from('invigilator_access_tokens')
            .select('id, token_ciphertext, label, created_at')
            .eq('exam_id', examId)
            .eq('is_revoked', false)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (existingToken) {
            const rawToken = decryptTokenForAdminCopy(existingToken.token_ciphertext);
            if (rawToken) {
                return res.status(200).json({
                    hasActiveLink: true,
                    token: rawToken,
                    label: existingToken.label,
                    createdAt: existingToken.created_at,
                    qrVerificationEnabled: Boolean(exam.qr_verification_enabled),
                });
            }
        }

        if (!autoCreate) {
            return res.status(200).json({
                hasActiveLink: false,
                token: null,
                qrVerificationEnabled: Boolean(exam.qr_verification_enabled),
            });
        }

        const generated = generateInvigilatorBearerToken();
        const { data: created, error: insErr } = await supabase
            .from('invigilator_access_tokens')
            .insert({
                exam_id: examId,
                token_hash: generated.tokenHash,
                token_ciphertext: generated.tokenCiphertext,
                is_revoked: false,
                created_by: (req as any).user?.id || null,
            })
            .select('id, label, created_at')
            .single();

        if (insErr || !created) {
            return res.status(500).json({ error: insErr?.message || 'Failed to generate invigilator link' });
        }

        return res.status(200).json({
            hasActiveLink: true,
            token: generated.rawToken,
            label: created.label,
            createdAt: created.created_at,
            qrVerificationEnabled: Boolean(exam.qr_verification_enabled),
        });
    } catch (err) {
        console.error('[ADMIN_INVIGILATOR_LINK] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── ADMIN: Rotate / Regenerate Invigilator Portal link ──────────────────────
export const rotateInvigilatorLink = async (req: Request, res: Response) => {
    try {
        const examId = String(req.params.id);

        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('id, qr_verification_enabled')
            .eq('id', examId)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found' });
        }

        const nowISO = new Date().toISOString();
        await supabase
            .from('invigilator_access_tokens')
            .update({ is_revoked: true, revoked_at: nowISO })
            .eq('exam_id', examId)
            .eq('is_revoked', false);

        const generated = generateInvigilatorBearerToken();
        const { data: created, error: insErr } = await supabase
            .from('invigilator_access_tokens')
            .insert({
                exam_id: examId,
                token_hash: generated.tokenHash,
                token_ciphertext: generated.tokenCiphertext,
                is_revoked: false,
                created_by: (req as any).user?.id || null,
            })
            .select('id, label, created_at')
            .single();

        if (insErr || !created) {
            return res.status(500).json({ error: insErr?.message || 'Failed to rotate invigilator link' });
        }

        return res.status(200).json({
            hasActiveLink: true,
            token: generated.rawToken,
            label: created.label,
            createdAt: created.created_at,
            qrVerificationEnabled: Boolean(exam.qr_verification_enabled),
        });
    } catch (err) {
        console.error('[ROTATE_INVIGILATOR_LINK] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── ADMIN: Revoke Invigilator Portal link ───────────────────────────────────
export const revokeInvigilatorLink = async (req: Request, res: Response) => {
    try {
        const examId = String(req.params.id);
        const nowISO = new Date().toISOString();

        const { error } = await supabase
            .from('invigilator_access_tokens')
            .update({ is_revoked: true, revoked_at: nowISO })
            .eq('exam_id', examId)
            .eq('is_revoked', false);

        if (error) {
            return res.status(400).json({ error: error.message });
        }

        return res.status(200).json({
            hasActiveLink: false,
            message: 'Invigilator access link revoked.',
        });
    } catch (err) {
        console.error('[REVOKE_INVIGILATOR_LINK] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── ADMIN: Reset a rejected or expired student verification back to PENDING ──
export const resetStudentQrVerification = async (req: Request, res: Response) => {
    try {
        const examId = String(req.params.id);
        const { rollNumber } = req.body;

        if (!rollNumber) {
            return res.status(400).json({ error: 'rollNumber is required' });
        }

        const { data: attempt, error: findErr } = await supabase
            .from('student_attempts')
            .select('id, status, verification_status')
            .eq('exam_id', examId)
            .eq('roll_number', String(rollNumber).trim())
            .single();

        if (findErr || !attempt) {
            return res.status(404).json({ error: 'Student attempt not found.' });
        }

        const nowISO = new Date().toISOString();
        const expiresAt = new Date(Date.now() + QR_TOKEN_TTL_MS).toISOString();
        const newNonce = generateQrNonce();

        const { data: existingQr } = await supabase
            .from('qr_verifications')
            .select('id')
            .eq('attempt_id', attempt.id)
            .maybeSingle();

        let verificationId = existingQr?.id || crypto.randomUUID();
        const qrToken = deriveStudentQrToken({
            verificationId,
            attemptId: attempt.id,
            examId,
            tokenNonce: newNonce,
        });
        const tokenHash = hashToken(qrToken);

        if (existingQr) {
            await supabase
                .from('qr_verifications')
                .update({
                    status: 'PENDING',
                    token_nonce: newNonce,
                    token_hash: tokenHash,
                    expires_at: expiresAt,
                    scanned_at: null,
                    decided_at: null,
                    invigilator_token_id: null,
                    updated_at: nowISO,
                })
                .eq('id', verificationId);
        } else {
            await supabase.from('qr_verifications').insert({
                id: verificationId,
                exam_id: examId,
                attempt_id: attempt.id,
                token_hash: tokenHash,
                token_nonce: newNonce,
                status: 'PENDING',
                expires_at: expiresAt,
            });
        }

        await supabase
            .from('student_attempts')
            .update({ verification_status: 'PENDING' })
            .eq('id', attempt.id);

        emitQrStatusToAttempt(attempt.id, {
            attemptId: attempt.id,
            verificationId,
            status: 'PENDING',
            qrToken,
            expiresAt,
        });
        emitQrStatusToMonitor(examId, {
            attemptId: attempt.id,
            verificationStatus: 'PENDING',
        });

        return res.status(200).json({ message: 'QR verification reset to PENDING.' });
    } catch (err) {
        console.error('[ADMIN_QR_RESET] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── STUDENT: Create or recover QR verification request (before starting) ────
export const requestQrVerification = async (req: Request, res: Response) => {
    try {
        const { exam_code, student_name, roll_number, department, app_version } = req.body;
        const normalizedCode = String(exam_code || '').replace(/\s+/g, '').trim();

        if (!normalizedCode || !student_name || !roll_number) {
            return res.status(400).json({ error: 'exam_code, student_name and roll_number are required' });
        }

        const versionCheck = validateAppVersion(app_version);
        if (!versionCheck.valid) {
            return res.status(400).json({
                error: 'Application Update Required',
                details: `Your application version is outdated or not supported for this examination. Required version: ${versionCheck.requiredVersion}. Installed version: ${versionCheck.clientVersion}. Please contact your examination administrator to get the latest application setup.`,
                required_version: versionCheck.requiredVersion,
                installed_version: versionCheck.clientVersion,
            });
        }

        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('id, title, exam_code, duration_minutes, status, qr_verification_enabled')
            .eq('exam_code', normalizedCode)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found. Check the exam code.' });
        }

        if (exam.status === 'DRAFT') {
            return res.status(403).json({ error: 'This exam has not been published yet.' });
        }
        if (exam.status === 'ENDED') {
            return res.status(403).json({ error: 'This exam has already ended.' });
        }
        if (exam.status === 'PUBLISHED') {
            return res.status(403).json({ error: 'Exam has not started yet. Please wait for the teacher to start the exam.' });
        }

        if (!exam.qr_verification_enabled) {
            return res.status(200).json({ qrRequired: false });
        }

        const trimmedName = String(student_name).trim();
        const trimmedRoll = String(roll_number).trim();
        const trimmedDept = department ? String(department).trim() : null;

        // Look up or create unstarted student attempt (start_time stays NULL while waiting!)
        let { data: attempt } = await supabase
            .from('student_attempts')
            .select('*')
            .eq('exam_id', exam.id)
            .eq('roll_number', trimmedRoll)
            .single();

        if (attempt) {
            if (['SUBMITTED', 'FORCE_SUBMITTED', 'AUTO_SUBMITTED'].includes(attempt.status)) {
                return res.status(403).json({ error: 'You have already submitted this exam.' });
            }
            if (attempt.status === 'ENDED_BY_ADMIN') {
                return res.status(403).json({ error: 'Your exam was ended by the admin.' });
            }

            // Case 3 & 4: Already approved and already started/resumed — go straight into exam without QR wait
            if (attempt.verification_status === 'APPROVED' && attempt.start_time) {
                return res.status(200).json({
                    qrRequired: false,
                    alreadyStarted: true,
                    attemptId: attempt.id,
                });
            }
        } else {
            const { data: createdAtt, error: attErr } = await supabase
                .from('student_attempts')
                .insert({
                    exam_id: exam.id,
                    student_name: trimmedName,
                    roll_number: trimmedRoll,
                    department: trimmedDept,
                    status: 'WAITING',
                    verification_status: 'PENDING',
                    start_time: null,
                    assigned_question_ids: null,
                })
                .select('*')
                .single();

            if (attErr && attErr.code === '23505') {
                const { data: raceAttempt } = await supabase
                    .from('student_attempts')
                    .select('*')
                    .eq('exam_id', exam.id)
                    .eq('roll_number', trimmedRoll)
                    .single();
                attempt = raceAttempt;
            } else if (attErr || !createdAtt) {
                return res.status(500).json({ error: attErr?.message || 'Failed to register verification attempt.' });
            } else {
                attempt = createdAtt;
            }
        }

        if (!attempt) {
            return res.status(500).json({ error: 'Unable to initialize verification request.' });
        }

        // If admin previously approved via restart/direct flag without a qr_verifications row
        if (attempt.verification_status === 'APPROVED') {
            const { data: existingQr } = await supabase
                .from('qr_verifications')
                .select('id, decided_at')
                .eq('attempt_id', attempt.id)
                .maybeSingle();
            const verId = existingQr?.id || attempt.id;
            return res.status(200).json({
                qrRequired: true,
                attemptId: attempt.id,
                verificationId: verId,
                verificationStatus: 'APPROVED',
                qrToken: null,
                subscribeSig: createSubscribeSignature(attempt.id, verId),
                decidedAt: existingQr?.decided_at || null,
                exam: {
                    id: exam.id,
                    title: exam.title,
                    exam_code: exam.exam_code,
                    duration_minutes: exam.duration_minutes,
                },
            });
        }

        // Look up or initialize qr_verifications row
        let { data: qrRow } = await supabase
            .from('qr_verifications')
            .select('*')
            .eq('attempt_id', attempt.id)
            .maybeSingle();

        let isNewlyCreatedQr = false;
        if (!qrRow) {
            const verificationId = crypto.randomUUID();
            const tokenNonce = generateQrNonce();
            const expiresAt = new Date(Date.now() + QR_TOKEN_TTL_MS).toISOString();
            const qrToken = deriveStudentQrToken({
                verificationId,
                attemptId: attempt.id,
                examId: exam.id,
                tokenNonce,
            });
            const tokenHash = hashToken(qrToken);

            const { data: insertedQr, error: qrErr } = await supabase
                .from('qr_verifications')
                .insert({
                    id: verificationId,
                    exam_id: exam.id,
                    attempt_id: attempt.id,
                    token_hash: tokenHash,
                    token_nonce: tokenNonce,
                    status: 'PENDING',
                    expires_at: expiresAt,
                })
                .select('*')
                .single();

            if (qrErr && qrErr.code === '23505') {
                const { data: raceQr } = await supabase
                    .from('qr_verifications')
                    .select('*')
                    .eq('attempt_id', attempt.id)
                    .single();
                qrRow = raceQr;
            } else if (qrErr || !insertedQr) {
                return res.status(500).json({ error: qrErr?.message || 'Failed to create QR verification token.' });
            } else {
                qrRow = insertedQr;
                isNewlyCreatedQr = true;
            }
        }

        // Handle expiry if still pending/scanned
        if ((qrRow.status === 'PENDING' || qrRow.status === 'SCANNED') && new Date(qrRow.expires_at).getTime() <= Date.now()) {
            await supabase
                .from('qr_verifications')
                .update({ status: 'EXPIRED', updated_at: new Date().toISOString() })
                .eq('id', qrRow.id)
                .in('status', ['PENDING', 'SCANNED']);
            await supabase
                .from('student_attempts')
                .update({ verification_status: 'EXPIRED' })
                .eq('id', attempt.id)
                .in('verification_status', ['PENDING', 'SCANNED']);
            qrRow.status = 'EXPIRED';
        }

        const canShowQr = qrRow.status === 'PENDING' || qrRow.status === 'SCANNED';
        const qrToken = canShowQr
            ? deriveStudentQrToken({
                verificationId: qrRow.id,
                attemptId: attempt.id,
                examId: exam.id,
                tokenNonce: qrRow.token_nonce,
            })
            : null;

        if (isNewlyCreatedQr) {
            emitQrStatusToMonitor(exam.id, {
                attemptId: attempt.id,
                verificationStatus: qrRow.status,
                name: attempt.student_name,
                rollNumber: attempt.roll_number,
            });
        }

        return res.status(200).json({
            qrRequired: true,
            attemptId: attempt.id,
            verificationId: qrRow.id,
            verificationStatus: qrRow.status,
            qrToken,
            subscribeSig: createSubscribeSignature(attempt.id, qrRow.id),
            expiresAt: qrRow.expires_at,
            scannedAt: qrRow.scanned_at,
            decidedAt: qrRow.decided_at,
            exam: {
                id: exam.id,
                title: exam.title,
                exam_code: exam.exam_code,
                duration_minutes: exam.duration_minutes,
            },
        });
    } catch (err) {
        console.error('[QR_REQUEST] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── STUDENT: Low-frequency fallback verification status check ───────────────
export const getQrStatusFallback = async (req: Request, res: Response) => {
    try {
        const attemptId = String(req.params.attemptId);
        const verificationId = String(req.query.verificationId || '');
        const sig = String(req.query.sig || '');

        if (!verifySubscribeSignature(attemptId, verificationId, sig)) {
            return res.status(403).json({ error: 'Invalid verification subscription signature.' });
        }

        const { data: qrRow } = await supabase
            .from('qr_verifications')
            .select('id, exam_id, status, expires_at, scanned_at, decided_at')
            .eq('id', verificationId)
            .eq('attempt_id', attemptId)
            .maybeSingle();

        const { data: attempt } = await supabase
            .from('student_attempts')
            .select('exam_id, verification_status')
            .eq('id', attemptId)
            .maybeSingle();

        if (!attempt) {
            return res.status(404).json({ error: 'Attempt not found' });
        }

        const { data: exam } = await supabase
            .from('exams')
            .select('status')
            .eq('id', attempt.exam_id)
            .maybeSingle();

        let status = qrRow?.status || attempt.verification_status || 'PENDING';
        if (qrRow && (status === 'PENDING' || status === 'SCANNED') && new Date(qrRow.expires_at).getTime() <= Date.now()) {
            await supabase
                .from('qr_verifications')
                .update({ status: 'EXPIRED', updated_at: new Date().toISOString() })
                .eq('id', qrRow.id)
                .in('status', ['PENDING', 'SCANNED']);
            status = 'EXPIRED';
        }

        return res.status(200).json({
            attemptId,
            verificationId,
            status,
            examStatus: exam?.status || 'ACTIVE',
            scannedAt: qrRow?.scanned_at || null,
            decidedAt: qrRow?.decided_at || null,
        });
    } catch (err) {
        console.error('[QR_STATUS_FALLBACK] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── INVIGILATOR: Validate exam code against bearer access token ─────────────
export const validateInvigilatorSession = async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const { exam } = (req as any).invigilatorSession;
    const normalizedCode = String(req.body?.exam_code || '').replace(/\s+/g, '').trim();

    if (!normalizedCode) {
        return res.status(400).json({ error: 'Exam code is required.' });
    }

    if (normalizedCode !== String(exam.exam_code).trim()) {
        const limit = checkRateLimit(`inv_code_fail:${ip}`, 15, 60_000);
        if (!limit.allowed) {
            return res.status(429).json({
                error: `Too many invalid exam code attempts. Retry in ${limit.retryAfterSeconds}s.`,
            });
        }
        return res.status(403).json({
            error: 'Exam code does not match the examination authorized by this invigilator link.',
        });
    }

    return res.status(200).json({
        authorized: true,
        exam: {
            id: exam.id,
            title: exam.title,
            exam_code: exam.exam_code,
            status: exam.status,
        },
    });
};

// ─── INVIGILATOR: Scan & validate student QR token ───────────────────────────
export const scanStudentQr = async (req: Request, res: Response) => {
    try {
        const ip = getClientIp(req);
        const { exam } = (req as any).invigilatorSession;
        const normalizedCode = String(req.body?.exam_code || '').replace(/\s+/g, '').trim();
        const rawQr = req.body?.qr_token;

        if (!normalizedCode || normalizedCode !== String(exam.exam_code).trim()) {
            return res.status(403).json({ error: 'Exam code does not match your authorized examination.' });
        }

        const parsed = parseStudentQrToken(rawQr);
        if (!parsed) {
            const limit = checkRateLimit(`inv_scan_fail:${ip}`, 60, 60_000);
            if (!limit.allowed) {
                return res.status(429).json({ error: `Too many invalid scan attempts. Retry in ${limit.retryAfterSeconds}s.` });
            }
            return res.status(400).json({ error: 'Invalid QR code format. Ensure you are scanning a valid EW SHIKEN student verification QR.' });
        }

        const { data: qrRow, error: qrErr } = await supabase
            .from('qr_verifications')
            .select('*')
            .eq('id', parsed.verificationId)
            .single();

        if (qrErr || !qrRow) {
            return res.status(404).json({ error: 'Verification record not found or already invalidated.' });
        }

        if (qrRow.exam_id !== exam.id) {
            return res.status(403).json({ error: 'This QR code belongs to a different examination.' });
        }

        if (!verifyPresentedQrToken(parsed.rawToken, qrRow)) {
            checkRateLimit(`inv_scan_fail:${ip}`, 60, 60_000);
            return res.status(400).json({ error: 'QR signature validation failed. Ask the student to refresh their screen.' });
        }

        const { data: attempt } = await supabase
            .from('student_attempts')
            .select('id, student_name, roll_number, department, status, verification_status')
            .eq('id', qrRow.attempt_id)
            .single();

        if (!attempt) {
            return res.status(404).json({ error: 'Associated student attempt not found.' });
        }

        // Check expiration for pending/scanned tokens
        if ((qrRow.status === 'PENDING' || qrRow.status === 'SCANNED') && new Date(qrRow.expires_at).getTime() <= Date.now()) {
            const nowISO = new Date().toISOString();
            await supabase
                .from('qr_verifications')
                .update({ status: 'EXPIRED', updated_at: nowISO })
                .eq('id', qrRow.id)
                .in('status', ['PENDING', 'SCANNED']);
            await supabase
                .from('student_attempts')
                .update({ verification_status: 'EXPIRED' })
                .eq('id', attempt.id)
                .in('verification_status', ['PENDING', 'SCANNED']);

            emitQrStatusToAttempt(attempt.id, {
                attemptId: attempt.id,
                verificationId: qrRow.id,
                status: 'EXPIRED',
            });

            return res.status(410).json({
                error: 'QR verification token has expired. Contact the examination administrator.',
                verificationStatus: 'EXPIRED',
            });
        }

        // Atomic idempotent PENDING -> SCANNED transition
        let currentStatus = qrRow.status;
        let scannedAt = qrRow.scanned_at;
        if (qrRow.status === 'PENDING') {
            const nowISO = new Date().toISOString();
            const { data: transitioned } = await supabase
                .from('qr_verifications')
                .update({ status: 'SCANNED', scanned_at: nowISO, updated_at: nowISO })
                .eq('id', qrRow.id)
                .eq('status', 'PENDING')
                .select('status, scanned_at')
                .maybeSingle();

            if (transitioned) {
                currentStatus = transitioned.status;
                scannedAt = transitioned.scanned_at;
                await supabase
                    .from('student_attempts')
                    .update({ verification_status: 'SCANNED' })
                    .eq('id', attempt.id)
                    .eq('verification_status', 'PENDING');

                emitQrStatusToAttempt(attempt.id, {
                    attemptId: attempt.id,
                    verificationId: qrRow.id,
                    status: 'SCANNED',
                    scannedAt,
                });
                emitQrStatusToMonitor(exam.id, {
                    attemptId: attempt.id,
                    verificationStatus: 'SCANNED',
                });
            } else {
                const { data: latest } = await supabase
                    .from('qr_verifications')
                    .select('status, scanned_at')
                    .eq('id', qrRow.id)
                    .single();
                if (latest) {
                    currentStatus = latest.status;
                    scannedAt = latest.scanned_at;
                }
            }
        }

        const socketOnline = isAttemptQrSocketConnected(attempt.id);

        return res.status(200).json({
            verificationId: qrRow.id,
            attemptId: attempt.id,
            studentName: attempt.student_name,
            rollNumber: attempt.roll_number,
            department: attempt.department || '',
            examTitle: exam.title,
            examCode: exam.exam_code,
            verificationStatus: currentStatus,
            connectionStatus: socketOnline ? 'CONNECTED' : 'DISCONNECTED',
            scannedAt,
            decidedAt: qrRow.decided_at || null,
        });
    } catch (err) {
        console.error('[INVIGILATOR_SCAN] Error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── INVIGILATOR: Atomic Allow / Reject helper ───────────────────────────────
const decideStudentQr = async (
    req: Request,
    res: Response,
    targetDecision: 'APPROVED' | 'REJECTED'
) => {
    try {
        const { exam, tokenId } = (req as any).invigilatorSession;
        const normalizedCode = String(req.body?.exam_code || '').replace(/\s+/g, '').trim();
        const verificationId = String(req.body?.verification_id || '').trim();

        if (!normalizedCode || normalizedCode !== String(exam.exam_code).trim()) {
            return res.status(403).json({ error: 'Exam code does not match your authorized examination.' });
        }
        if (!verificationId) {
            return res.status(400).json({ error: 'verification_id is required.' });
        }

        // Pre-check expiry before committing approval
        const { data: currentRow } = await supabase
            .from('qr_verifications')
            .select('id, exam_id, attempt_id, status, expires_at, decided_at')
            .eq('id', verificationId)
            .eq('exam_id', exam.id)
            .single();

        if (!currentRow) {
            return res.status(404).json({ error: 'Verification request not found for this examination.' });
        }

        if ((currentRow.status === 'PENDING' || currentRow.status === 'SCANNED') && new Date(currentRow.expires_at).getTime() <= Date.now()) {
            const nowISO = new Date().toISOString();
            await supabase
                .from('qr_verifications')
                .update({ status: 'EXPIRED', updated_at: nowISO })
                .eq('id', currentRow.id)
                .in('status', ['PENDING', 'SCANNED']);
            await supabase
                .from('student_attempts')
                .update({ verification_status: 'EXPIRED' })
                .eq('id', currentRow.attempt_id)
                .in('verification_status', ['PENDING', 'SCANNED']);

            emitQrStatusToAttempt(currentRow.attempt_id, {
                attemptId: currentRow.attempt_id,
                verificationId: currentRow.id,
                status: 'EXPIRED',
            });

            return res.status(410).json({
                error: 'Verification token has expired.',
                verificationStatus: 'EXPIRED',
            });
        }

        const nowISO = new Date().toISOString();
        const { data: updated } = await supabase
            .from('qr_verifications')
            .update({
                status: targetDecision,
                decided_at: nowISO,
                invigilator_token_id: tokenId,
                updated_at: nowISO,
            })
            .eq('id', verificationId)
            .eq('exam_id', exam.id)
            .in('status', ['PENDING', 'SCANNED'])
            .select('id, attempt_id, status, decided_at')
            .maybeSingle();

        if (updated) {
            await supabase
                .from('student_attempts')
                .update({ verification_status: targetDecision })
                .eq('id', updated.attempt_id)
                .in('verification_status', ['PENDING', 'SCANNED']);

            emitQrStatusToAttempt(updated.attempt_id, {
                attemptId: updated.attempt_id,
                verificationId: updated.id,
                status: targetDecision,
                decidedAt: updated.decided_at,
            });
            emitQrStatusToMonitor(exam.id, {
                attemptId: updated.attempt_id,
                verificationStatus: targetDecision,
            });

            return res.status(200).json({
                success: true,
                verificationStatus: targetDecision,
                alreadyDecided: false,
                decidedAt: updated.decided_at,
            });
        }

        // Concurrent/duplicate transition handling
        const { data: latest } = await supabase
            .from('qr_verifications')
            .select('id, status, decided_at')
            .eq('id', verificationId)
            .eq('exam_id', exam.id)
            .single();

        if (!latest) {
            return res.status(404).json({ error: 'Verification record not found.' });
        }

        if (latest.status === targetDecision) {
            return res.status(200).json({
                success: true,
                verificationStatus: latest.status,
                alreadyDecided: true,
                decidedAt: latest.decided_at,
            });
        }

        if (latest.status === 'EXPIRED') {
            return res.status(410).json({
                error: 'Verification token has expired.',
                verificationStatus: 'EXPIRED',
            });
        }

        return res.status(409).json({
            error: `Student has already been ${latest.status} by another action.`,
            verificationStatus: latest.status,
            decidedAt: latest.decided_at,
        });
    } catch (err) {
        console.error(`[INVIGILATOR_${targetDecision}] Error:`, err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const approveStudentQr = (req: Request, res: Response) => decideStudentQr(req, res, 'APPROVED');
export const rejectStudentQr = (req: Request, res: Response) => decideStudentQr(req, res, 'REJECTED');

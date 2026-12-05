const INSECURE_PLACEHOLDER_SECRETS = new Set([
    '',
    'super_secret_exam_key',
    'your_service_role_key_here',
    'changeme',
    'secret',
]);

let warnedDevJwtFallback = false;

/**
 * Returns true when running in production / Render hosted environments.
 */
export function isProductionEnvironment(): boolean {
    return process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
}

/**
 * Resolves JWT signing/verification secret.
 * Production fails fast if missing or equal to any known insecure default.
 */
export function getJwtSecret(): string {
    const raw = (process.env.JWT_SECRET || '').trim();
    if (!raw || INSECURE_PLACEHOLDER_SECRETS.has(raw)) {
        if (isProductionEnvironment()) {
            throw new Error(
                'FATAL SECURITY ERROR: JWT_SECRET must be set to a strong non-default secret in production.'
            );
        }
        if (!warnedDevJwtFallback) {
            warnedDevJwtFallback = true;
            console.warn('[SECURITY] JWT_SECRET not set; using ephemeral development-only fallback.');
        }
        return 'ew_shiken_dev_only_local_jwt_secret';
    }
    return raw;
}

/**
 * Resolves QR cryptographic key secret, preferring dedicated QR_VERIFICATION_SECRET
 * and falling back to validated JWT_SECRET (never to hardcoded literal defaults in prod).
 */
export function getQrVerificationSecret(): string {
    const dedicated = (process.env.QR_VERIFICATION_SECRET || '').trim();
    if (dedicated && !INSECURE_PLACEHOLDER_SECRETS.has(dedicated)) {
        return dedicated;
    }
    return getJwtSecret();
}

/**
 * Validates required runtime secrets at server startup so misconfigured
 * production instances fail safely instead of operating with hardcoded defaults.
 */
export function validateRequiredSecrets(): void {
    getJwtSecret();
    getQrVerificationSecret();

    if (isProductionEnvironment()) {
        const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
        const supabaseKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
        if (!supabaseUrl || !supabaseKey || INSECURE_PLACEHOLDER_SECRETS.has(supabaseKey)) {
            throw new Error(
                'FATAL CONFIGURATION ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured in production.'
            );
        }
    }
}

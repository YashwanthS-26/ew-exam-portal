-- Migration 007: QR Code-Based Student Verification & Invigilator Approval System

-- 1. Optional exam-level toggle (OFF by default for full backward compatibility)
ALTER TABLE exams
ADD COLUMN IF NOT EXISTS qr_verification_enabled BOOLEAN DEFAULT FALSE;

-- 2. Track authoritative verification state directly on student_attempts lifecycle
ALTER TABLE student_attempts
ADD COLUMN IF NOT EXISTS verification_status VARCHAR(30) DEFAULT 'NOT_REQUIRED';

-- 3. Revocable, high-entropy bearer tokens scoped to specific exams for passwordless Invigilator Portal access
CREATE TABLE IF NOT EXISTS invigilator_access_tokens (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    exam_id UUID NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    token_ciphertext TEXT NOT NULL,
    label VARCHAR(120) DEFAULT 'Default Invigilator Link',
    is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    revoked_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_invigilator_tokens_exam_active
    ON invigilator_access_tokens(exam_id, is_revoked);
CREATE INDEX IF NOT EXISTS idx_invigilator_tokens_hash
    ON invigilator_access_tokens(token_hash);

-- 4. Per-attempt QR verification records (strict 1:1 with student_attempts)
CREATE TABLE IF NOT EXISTS qr_verifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    exam_id UUID NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
    attempt_id UUID NOT NULL UNIQUE REFERENCES student_attempts(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    token_nonce TEXT NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    scanned_at TIMESTAMP WITH TIME ZONE,
    decided_at TIMESTAMP WITH TIME ZONE,
    invigilator_token_id UUID REFERENCES invigilator_access_tokens(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_qr_verifications_exam_status
    ON qr_verifications(exam_id, status);
CREATE INDEX IF NOT EXISTS idx_qr_verifications_token_hash
    ON qr_verifications(token_hash);
CREATE INDEX IF NOT EXISTS idx_qr_verifications_attempt_id
    ON qr_verifications(attempt_id);

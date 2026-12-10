-- Migration 010: Calculator setting, authoritative resume/timer extensions, soft-delete results, and grace marks
-- Safe & backward-compatible: adds defaulted/nullable columns without modifying or deleting existing records.

-- 1. Feature 1: Per-exam Calculator Required toggle (disabled by default)
ALTER TABLE exams
    ADD COLUMN IF NOT EXISTS calculator_enabled BOOLEAN DEFAULT FALSE;

-- 2. Feature 2, 3 & 6: Server-authoritative timer extension, resume preservation, and notification tracking
ALTER TABLE student_attempts
    ADD COLUMN IF NOT EXISTS extra_seconds INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS preserved_remaining_seconds INTEGER,
    ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS last_question_index INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS delivered_notifications JSONB DEFAULT '[]'::jsonb;

-- 3. Feature 4: Auditable result soft-deletion & common grace marks preserving original calculated marks
ALTER TABLE results
    ADD COLUMN IF NOT EXISTS original_score NUMERIC(8,2),
    ADD COLUMN IF NOT EXISTS grace_marks NUMERIC(8,2) NOT NULL DEFAULT 0.0,
    ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS delete_reason TEXT,
    ADD COLUMN IF NOT EXISTS grace_applied_by UUID REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS grace_applied_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_results_exam_active
    ON results(exam_id)
    WHERE deleted_at IS NULL;

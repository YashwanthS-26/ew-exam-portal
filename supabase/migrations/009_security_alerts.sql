-- Migration 009: Extend existing violations table for persistent Live Suspicious Activity Alerts
--
-- Reuses the existing `violations` table (001_create_schema.sql) and its `idx_violations_attempt_id`
-- index (005_performance_indexes.sql) to avoid duplicate tables.
-- Backward-compatible: adds optional/defaulted columns without touching existing data.

ALTER TABLE violations
    ADD COLUMN IF NOT EXISTS event_id VARCHAR(128),
    ADD COLUMN IF NOT EXISTS exam_id UUID REFERENCES exams(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS severity VARCHAR(20) NOT NULL DEFAULT 'MEDIUM',
    ADD COLUMN IF NOT EXISTS detected_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS acknowledged_by UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_violations_event_id
    ON violations(event_id)
    WHERE event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_violations_exam_detected
    ON violations(exam_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_violations_exam_unack
    ON violations(exam_id, acknowledged_at)
    WHERE acknowledged_at IS NULL;

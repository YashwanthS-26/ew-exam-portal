-- Migration 006: Independent Per-Attempt Option Randomization & Question Order Persistence

-- 1. Optional exam-level toggle for MCQ option shuffling (defaults to TRUE for maximum randomization)
ALTER TABLE exams
ADD COLUMN IF NOT EXISTS option_randomization_enabled BOOLEAN DEFAULT TRUE;

-- 2. Persist per-question shuffled option order per student attempt (maps question_id -> array of original option IDs)
ALTER TABLE student_attempts
ADD COLUMN IF NOT EXISTS assigned_option_orders JSONB;

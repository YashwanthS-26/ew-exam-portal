-- Migration 008: Allow NULL on optional MCQ choices (option_c, option_d)
--
-- Why needed:
--   001_create_schema.sql defined option_c and option_d as TEXT NOT NULL,
--   whereas addQuestions and addSingleQuestion in examController.ts intentionally
--   insert NULL for 2-option or 3-option MCQs (consistent with question_bank in 003).
--
-- Effect on existing records:
--   100% backward-compatible and non-destructive. Existing rows with non-null values
--   remain untouched; only future 2-option/3-option question inserts are unblocked.

ALTER TABLE questions
    ALTER COLUMN option_c DROP NOT NULL,
    ALTER COLUMN option_d DROP NOT NULL;

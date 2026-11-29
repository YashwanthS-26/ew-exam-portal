-- Migration 005: Performance and Lookup Indexes for High-Concurrency Examination (80-100+ students)

-- 1. Index questions by exam_id for rapid question fetching and joins
CREATE INDEX IF NOT EXISTS idx_questions_exam_id ON questions(exam_id);

-- 2. Index student_attempts by socket_id for real-time disconnect and live socket mapping
CREATE INDEX IF NOT EXISTS idx_student_attempts_socket_id ON student_attempts(socket_id);

-- 3. Index student_attempts by exam_id and status for live monitoring snapshots and aggregations
CREATE INDEX IF NOT EXISTS idx_student_attempts_exam_id ON student_attempts(exam_id);
CREATE INDEX IF NOT EXISTS idx_student_attempts_exam_status ON student_attempts(exam_id, status);

-- 4. Index student_answers by attempt_id for fast answer hydration and evaluation queries
CREATE INDEX IF NOT EXISTS idx_student_answers_attempt_id ON student_answers(attempt_id);

-- 5. Index results by exam_id for instant admin results table retrieval and leaderboards
CREATE INDEX IF NOT EXISTS idx_results_exam_id ON results(exam_id);

-- 6. Index violations by attempt_id for monitoring alerts and proctoring reviews
CREATE INDEX IF NOT EXISTS idx_violations_attempt_id ON violations(attempt_id);

-- 7. Index announcements by exam_id for prompt broadcast delivery
CREATE INDEX IF NOT EXISTS idx_announcements_exam_id ON announcements(exam_id);

-- 8. Index audit_logs by exam_id for post-exam auditing and telemetry
CREATE INDEX IF NOT EXISTS idx_audit_logs_exam_id ON audit_logs(exam_id);

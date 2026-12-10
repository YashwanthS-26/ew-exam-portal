import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { flushAttemptToSupabase } from '../redisSyncWorker';
import { emitAttemptSubmittedToAdmins } from '../socket';
import { persistAnswersForAttempt, IncomingAnswerItem } from './studentController';

export interface EvaluationOutcome {
    success: boolean;
    message?: string;
    alreadyEvaluated?: boolean;
    statusCode?: number;
    error?: any;
    examId?: string;
    showResultsToStudents?: boolean;
    score?: number;
    correct?: number;
    incorrect?: number;
    skipped?: number;
    totalMarks?: number;
    percentage?: number;
}

// Per-attempt mutex within this server instance so concurrent Socket, HTTP fallback,
// and exam:end handlers serialize cleanly instead of racing DB writes.
const inFlightSubmissions = new Map<string, Promise<EvaluationOutcome>>();

const formatExistingResult = (existingResult: any, examId: string, showResultsToStudents: boolean): EvaluationOutcome => ({
    success: true,
    message: 'Already evaluated',
    alreadyEvaluated: true,
    examId,
    showResultsToStudents,
    score: Number(existingResult.final_score ?? 0),
    correct: Number(existingResult.correct_count ?? 0),
    incorrect: Number(existingResult.wrong_count ?? 0),
    skipped: Number(existingResult.skipped_count ?? 0),
    totalMarks: Number(existingResult.total_marks ?? 0),
    percentage: Number(existingResult.percentage ?? 0),
});

// ─── Core evaluation logic (idempotent + concurrent-safe) ─────────────────────
export const evaluateExam = async (attemptId: string, reason: string = 'normal'): Promise<EvaluationOutcome> => {
    try {
        console.log(`[EVALUATE] Evaluating attempt=${attemptId}, reason=${reason}`);

        const { data: attempt, error: attemptError } = await supabase
            .from('student_attempts')
            .select('id, exam_id, status, assigned_question_ids, submit_reason, submission_time')
            .eq('id', attemptId)
            .maybeSingle();

        if (attemptError || !attempt) {
            console.error(`[EVALUATE] Attempt not found: ${attemptId}`, attemptError);
            return { success: false, statusCode: 404, error: 'Attempt not found' };
        }

        if (attempt.status === 'ENDED_BY_ADMIN') {
            return { success: false, statusCode: 403, error: 'Your exam was ended by the admin.' };
        }

        const { data: examMeta } = await supabase
            .from('exams')
            .select('lock_question_navigation, show_results_to_students')
            .eq('id', attempt.exam_id)
            .maybeSingle();
        const showResults = Boolean(examMeta?.show_results_to_students);

        // Check if already evaluated — return existing score idempotently without duplicate insert
        const { data: existingResult } = await supabase
            .from('results')
            .select('*')
            .eq('attempt_id', attemptId)
            .maybeSingle();

        if (existingResult) {
            // Ensure student_attempts status is SUBMITTED if still non-terminal
            await supabase.from('student_attempts')
                .update({
                    status: 'SUBMITTED',
                    submission_time: attempt.submission_time || new Date().toISOString(),
                    submit_reason: attempt.submit_reason || reason || 'normal',
                })
                .eq('id', attemptId)
                .in('status', ['WAITING', 'IN_PROGRESS', 'DISCONNECTED']);

            // If soft-deleted by admin, never recreate result automatically on background submit
            if (existingResult.deleted_at) {
                return {
                    success: true,
                    message: 'Attempt finalized (result previously deleted by admin)',
                    alreadyEvaluated: true,
                    examId: attempt.exam_id,
                    showResultsToStudents: false,
                };
            }

            return formatExistingResult(existingResult, attempt.exam_id, showResults);
        }

        // Fetch student's saved answers & exam questions in parallel
        const [{ data: answers, error: answerError }, { data: questions, error: qError }] = await Promise.all([
            supabase
                .from('student_answers')
                .select('question_id, selected_option')
                .eq('attempt_id', attemptId),
            supabase
                .from('questions')
                .select('id, correct_option, marks, negative_marks')
                .eq('exam_id', attempt.exam_id),
        ]);

        if (answerError) throw answerError;
        if (qError) throw qError;

        const questionMap = new Map((questions || []).map(q => [q.id, q]));
        const answerMap = new Map((answers || []).map(a => [a.question_id, a.selected_option]));

        const normalizeCanonicalOptions = (raw: string | null | undefined): string => {
            if (!raw) return '';
            return String(raw)
                .split(',')
                .map(s => s.trim().toUpperCase())
                .filter(Boolean)
                .sort()
                .join(',');
        };

        let correctCount = 0;
        let wrongCount = 0;
        let skippedCount = 0;
        let totalMarks = 0;
        let negativeMarksTotal = 0;

        const allAssignedIds: string[] = Array.isArray(attempt.assigned_question_ids)
            ? attempt.assigned_question_ids
            : [];

        for (const qId of allAssignedIds) {
            const q = questionMap.get(qId);
            if (!q) continue;

            const selectedOption = answerMap.get(qId);

            if (selectedOption === undefined || selectedOption === null || selectedOption === '' || selectedOption === 'null') {
                skippedCount++;
            } else if (normalizeCanonicalOptions(selectedOption) === normalizeCanonicalOptions(q.correct_option)) {
                correctCount++;
                totalMarks += Number(q.marks);
            } else {
                wrongCount++;
                totalMarks -= Number(q.negative_marks);
                negativeMarksTotal += Number(q.negative_marks);
            }
        }

        // If Question Navigation is locked and submission is normal (not auto-timeout/force), all questions must be answered
        if (reason === 'normal' && skippedCount > 0 && examMeta?.lock_question_navigation) {
            console.warn(`[EVALUATE] Rejected normal submit for attempt ${attemptId}: navigation locked and ${skippedCount} skipped.`);
            return {
                success: false,
                statusCode: 400,
                error: 'All questions must be answered sequentially before submitting.',
            };
        }

        const maxPossibleMarks = allAssignedIds.reduce((sum, qId) => {
            const q = questionMap.get(qId);
            return sum + (q ? Number(q.marks) : 0);
        }, 0);

        const rawPct = maxPossibleMarks > 0 ? (totalMarks / maxPossibleMarks) * 100 : 0;
        const roundedPct = Number(rawPct.toFixed(2));

        const resultRow: Record<string, any> = {
            attempt_id: attemptId,
            exam_id: attempt.exam_id,
            correct_count: correctCount,
            wrong_count: wrongCount,
            skipped_count: skippedCount,
            total_marks: maxPossibleMarks,
            negative_marks: negativeMarksTotal,
            original_score: totalMarks,
            grace_marks: 0,
            final_score: totalMarks,
            percentage: roundedPct,
        };

        let { error: resultError } = await supabase
            .from('results')
            .insert([resultRow]);

        if (resultError && resultError.code === '42703') {
            delete resultRow.original_score;
            delete resultRow.grace_marks;
            const retry = await supabase.from('results').insert([resultRow]);
            resultError = retry.error;
        }

        if (resultError) {
            // Concurrent submission won the unique constraint (attempt_id) — handle idempotently!
            if (resultError.code === '23505') {
                const { data: winnerResult } = await supabase
                    .from('results')
                    .select('*')
                    .eq('attempt_id', attemptId)
                    .maybeSingle();

                if (winnerResult) {
                    await supabase.from('student_attempts')
                        .update({
                            status: 'SUBMITTED',
                            submission_time: attempt.submission_time || new Date().toISOString(),
                            submit_reason: attempt.submit_reason || reason || 'normal',
                        })
                        .eq('id', attemptId)
                        .in('status', ['WAITING', 'IN_PROGRESS', 'DISCONNECTED']);

                    return formatExistingResult(winnerResult, attempt.exam_id, showResults);
                }
            }
            console.error('[EVALUATE] Failed to save result:', resultError);
            throw resultError;
        }

        const nowISO = new Date().toISOString();
        await supabase.from('student_attempts')
            .update({
                status: 'SUBMITTED',
                submission_time: nowISO,
                submit_reason: reason || 'normal',
            })
            .eq('id', attemptId)
            .in('status', ['WAITING', 'IN_PROGRESS', 'DISCONNECTED']);

        console.log(`[EVALUATE] Saved result OK attempt=${attemptId} score=${totalMarks}/${maxPossibleMarks} (${correctCount}/${wrongCount}/${skippedCount})`);

        return {
            success: true,
            alreadyEvaluated: false,
            examId: attempt.exam_id,
            showResultsToStudents: showResults,
            score: totalMarks,
            correct: correctCount,
            incorrect: wrongCount,
            skipped: skippedCount,
            totalMarks: maxPossibleMarks,
            percentage: roundedPct,
        };
    } catch (err) {
        console.error('[EVALUATE] Fatal error:', err);
        return { success: false, statusCode: 500, error: 'Evaluation failed' };
    }
};

/**
 * Shared authoritative finalization pipeline used by Socket.IO submit_exam,
 * HTTP POST /api/attempts/:attemptId/submit fallback, force_submit, and exam:end.
 */
export const finalizeAndSubmitAttempt = async (params: {
    attemptId: string;
    examId?: string;
    reason?: string;
    pendingAnswers?: IncomingAnswerItem[];
}): Promise<EvaluationOutcome> => {
    const attemptId = String(params.attemptId || '').trim();
    const reason = (params.reason || 'normal').trim() || 'normal';
    if (!attemptId) {
        return { success: false, statusCode: 400, error: 'Missing attemptId' };
    }

    const existingPromise = inFlightSubmissions.get(attemptId);
    if (existingPromise) {
        return existingPromise;
    }

    const run = (async (): Promise<EvaluationOutcome> => {
        try {
            // Persist any pending answers bundled with fallback submit BEFORE evaluation
            if (Array.isArray(params.pendingAnswers) && params.pendingAnswers.length > 0) {
                const saveRes = await persistAnswersForAttempt(attemptId, params.pendingAnswers);
                if (!saveRes.ok && !saveRes.terminal) {
                    return {
                        success: false,
                        statusCode: saveRes.status,
                        error: saveRes.error,
                    };
                }
            }

            await flushAttemptToSupabase(attemptId);
            const outcome = await evaluateExam(attemptId, reason);

            if (outcome.success && !outcome.alreadyEvaluated && outcome.examId) {
                emitAttemptSubmittedToAdmins({
                    attemptId,
                    examId: params.examId || outcome.examId,
                    reason,
                });
            }

            return outcome;
        } finally {
            inFlightSubmissions.delete(attemptId);
        }
    })();

    inFlightSubmissions.set(attemptId, run);
    return run;
};

// ─── HTTP: POST /api/attempts/:attemptId/submit ───────────────────────────────
export const submitExam = async (req: Request, res: Response) => {
    const attemptId = String(req.params.attemptId || '').trim();
    const { reason, answers } = (req.body || {}) as {
        reason?: string;
        answers?: IncomingAnswerItem[];
    };
    if (!attemptId) return res.status(400).json({ error: 'Missing attemptId' });

    const outcome = await finalizeAndSubmitAttempt({
        attemptId,
        reason: reason || 'normal',
        pendingAnswers: Array.isArray(answers) ? answers : undefined,
    });

    if (!outcome.success) {
        return res.status(outcome.statusCode || 400).json({
            error: typeof outcome.error === 'string' ? outcome.error : 'Evaluation failed',
        });
    }

    const clientResult = outcome.showResultsToStudents
        ? {
            score: outcome.score,
            correct: outcome.correct,
            incorrect: outcome.incorrect,
            skipped: outcome.skipped,
            totalMarks: outcome.totalMarks,
            percentage: outcome.percentage,
        }
        : undefined;

    return res.status(200).json({
        success: true,
        message: 'Exam submitted and evaluated successfully',
        alreadySubmitted: Boolean(outcome.alreadyEvaluated),
        ...(clientResult ? { result: clientResult } : {}),
    });
};

// ─── HTTP: POST /api/attempts/:attemptId/re-evaluate ─────────────────────────
// Deletes the existing result row and re-runs evaluation from scratch.
// Use this to fix students who got score=0 due to a previous sync/save bug.
export const reEvaluate = async (req: Request, res: Response) => {
    const { attemptId } = req.params;
    const id = String(attemptId);
    if (!id) return res.status(400).json({ error: 'Missing attemptId' });

    console.log(`[RE-EVALUATE] Requested for attempt: ${id}`);

    const { error: deleteErr } = await supabase
        .from('results')
        .delete()
        .eq('attempt_id', id);

    if (deleteErr) {
        console.error('[RE-EVALUATE] Could not delete old result:', deleteErr);
        return res.status(500).json({ error: 'Could not delete old result: ' + deleteErr.message });
    }

    const result = await evaluateExam(id);
    if (result.success) {
        res.status(200).json({ message: 'Re-evaluated successfully', result });
    } else {
        res.status(500).json({ error: 'Re-evaluation failed' });
    }
};


export const getResults = async (req: Request, res: Response) => {
    const { examId } = req.params;

    const { data, error } = await supabase
        .from('results')
        .select('*, student_attempts(student_name, roll_number)')
        .eq('exam_id', examId)
        .order('final_score', { ascending: false });

    if (error) {
        return res.status(500).json({ error: 'Failed to fetch results' });
    }

    res.status(200).json(data);
};

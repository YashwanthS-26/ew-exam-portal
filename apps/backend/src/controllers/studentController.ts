import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { joinExam as examJoinExam } from './examController';
import { formatQuestionsForClient } from '../utils/randomization';
import { updateLiveStudentAnswers } from '../socket';

export const TERMINAL_ATTEMPT_STATUSES = new Set([
    'SUBMITTED',
    'FORCE_SUBMITTED',
    'AUTO_SUBMITTED',
    'ENDED_BY_ADMIN',
]);

export interface IncomingAnswerItem {
    questionId: string;
    selectedOption: string | null;
}

export type PersistAnswersResult =
    | { ok: true; saved: number }
    | { ok: false; status: number; error: string; terminal?: boolean };

export interface PersistAnswersOptions {
    lastQuestionIndex?: number;
    deliveredNotifications?: number[];
}

/**
 * Validates and idempotently persists answers for an active attempt.
 * Shared between HTTP POST /answers and HTTP POST /submit fallback.
 */
export const persistAnswersForAttempt = async (
    attemptId: string,
    rawAnswers: IncomingAnswerItem[],
    options?: PersistAnswersOptions
): Promise<PersistAnswersResult> => {
    const hasAnswers = Array.isArray(rawAnswers) && rawAnswers.length > 0;
    const hasMeta =
        (typeof options?.lastQuestionIndex === 'number' && Number.isFinite(options.lastQuestionIndex) && options.lastQuestionIndex >= 0) ||
        Array.isArray(options?.deliveredNotifications);

    if (!attemptId || (!hasAnswers && !hasMeta)) {
        return { ok: false, status: 400, error: 'Invalid payload' };
    }

    const { data: attempt, error: attemptErr } = await supabase
        .from('student_attempts')
        .select('id, exam_id, status, assigned_question_ids')
        .eq('id', attemptId)
        .maybeSingle();

    if (attemptErr || !attempt) {
        return { ok: false, status: 404, error: 'Attempt not found' };
    }

    if (TERMINAL_ATTEMPT_STATUSES.has(attempt.status)) {
        return {
            ok: false,
            status: 403,
            error: 'This examination attempt is already finalized and cannot be modified.',
            terminal: true,
        };
    }

    const nowISO = new Date().toISOString();

    if (!hasAnswers) {
        // Metadata-only update (current question index / delivered notifications)
        const metaUpdate: Record<string, any> = { last_active_at: nowISO };
        if (typeof options?.lastQuestionIndex === 'number' && Number.isFinite(options.lastQuestionIndex) && options.lastQuestionIndex >= 0) {
            metaUpdate.last_question_index = Math.floor(options.lastQuestionIndex);
        }
        if (Array.isArray(options?.deliveredNotifications)) {
            metaUpdate.delivered_notifications = Array.from(
                new Set(options.deliveredNotifications.filter((n) => typeof n === 'number' && Number.isFinite(n)))
            );
        }
        const { error: metaErr } = await supabase
            .from('student_attempts')
            .update(metaUpdate)
            .eq('id', attemptId);
        if (metaErr && metaErr.code !== '42703') {
            console.warn('[saveAnswers] Optional metadata update failed:', metaErr.message);
        }
        return { ok: true, saved: 0 };
    }

    const assignedIds: string[] = Array.isArray(attempt.assigned_question_ids)
        ? attempt.assigned_question_ids
        : [];
    const assignedSet = assignedIds.length > 0 ? new Set(assignedIds) : null;

    // Deduplicate within batch (latest entry wins) and restrict strictly to assigned questions
    const dedupedMap = new Map<string, string | null>();
    for (const item of rawAnswers) {
        const qId = String(item?.questionId || '').trim();
        if (!qId) continue;
        if (assignedSet && !assignedSet.has(qId)) continue;
        const opt = item.selectedOption === undefined || item.selectedOption === '' ? null : item.selectedOption;
        dedupedMap.set(qId, opt);
    }

    const answers = Array.from(dedupedMap.entries()).map(([questionId, selectedOption]) => ({
        questionId,
        selectedOption,
    }));

    if (answers.length === 0) {
        return { ok: false, status: 400, error: 'No valid assigned question IDs in payload' };
    }

    if (attempt.exam_id) {
        const { data: exam } = await supabase
            .from('exams')
            .select('lock_question_navigation')
            .eq('id', attempt.exam_id)
            .maybeSingle();

        if (exam?.lock_question_navigation && assignedIds.length > 0) {
            const { data: existingAnswers } = await supabase
                .from('student_answers')
                .select('question_id, selected_option')
                .eq('attempt_id', attemptId)
                .not('selected_option', 'is', null);

            const answeredMap = new Map((existingAnswers || []).map(a => [a.question_id, a.selected_option]));
            const incomingMap = new Map(answers.map(a => [a.questionId, a.selectedOption]));

            for (const a of answers) {
                const qIndex = assignedIds.indexOf(a.questionId);
                if (qIndex > 0) {
                    for (let j = 0; j < qIndex; j++) {
                        const prevQId = assignedIds[j];
                        const hasPrev = answeredMap.has(prevQId) || (incomingMap.has(prevQId) && incomingMap.get(prevQId) !== null);
                        if (!hasPrev) {
                            return {
                                ok: false,
                                status: 403,
                                error: 'Question navigation is locked. Questions must be answered sequentially.',
                            };
                        }
                    }
                }

                if (answeredMap.has(a.questionId) && a.selectedOption !== answeredMap.get(a.questionId)) {
                    let hasSubsequentAnswered = false;
                    for (let k = qIndex + 1; k < assignedIds.length; k++) {
                        if (answeredMap.has(assignedIds[k])) {
                            hasSubsequentAnswered = true;
                            break;
                        }
                    }
                    if (hasSubsequentAnswered) {
                        return {
                            ok: false,
                            status: 403,
                            error: 'Question navigation is locked. You cannot modify previous answers.',
                        };
                    }
                }
            }
        }
    }

    const upsertPayload = answers.map(a => ({
        attempt_id: attemptId,
        question_id: a.questionId,
        selected_option: a.selectedOption,
        saved_at: nowISO,
    }));

    const { error } = await supabase
        .from('student_answers')
        .upsert(upsertPayload, { onConflict: 'attempt_id, question_id' });

    if (error) {
        console.error('[saveAnswers] Supabase upsert error:', error);
        return { ok: false, status: 500, error: 'Failed to save answers' };
    }

    // Best-effort tracking of last_active_at, question index, and delivered notifications
    const metaUpdate: Record<string, any> = { last_active_at: nowISO };
    if (typeof options?.lastQuestionIndex === 'number' && Number.isFinite(options.lastQuestionIndex) && options.lastQuestionIndex >= 0) {
        metaUpdate.last_question_index = Math.floor(options.lastQuestionIndex);
    }
    if (Array.isArray(options?.deliveredNotifications)) {
        metaUpdate.delivered_notifications = Array.from(
            new Set(options.deliveredNotifications.filter((n) => typeof n === 'number' && Number.isFinite(n)))
        );
    }
    const { error: metaErr } = await supabase
        .from('student_attempts')
        .update(metaUpdate)
        .eq('id', attemptId);
    if (metaErr && metaErr.code !== '42703') {
        console.warn('[saveAnswers] Optional metadata update warning:', metaErr.message);
    }

    if (attempt.exam_id) {
        updateLiveStudentAnswers(attempt.exam_id, attemptId, answers);
    }

    return { ok: true, saved: answers.length };
};

// Student joining the exam - delegates to authoritative examController.joinExam for 100% route consistency
export const joinExam = async (req: Request, res: Response) => {
    // Normalize aliases so /api/attempts/join and /api/exams/join accept identical parameters
    req.body = {
        ...req.body,
        exam_code: req.body?.exam_code || req.body?.examCode,
        student_name: req.body?.student_name || req.body?.name,
        roll_number: req.body?.roll_number || req.body?.rollNumber,
        department: req.body?.department,
        app_version: req.body?.app_version || req.body?.appVersion,
    };
    return examJoinExam(req, res);
};

export const getQuestionsForAttempt = async (req: Request, res: Response) => {
    try {
        const attemptId = String(req.params.attemptId);

        let { data: attempt, error: attemptError } = await supabase
            .from('student_attempts')
            .select('assigned_question_ids, assigned_option_orders, exam_id')
            .eq('id', attemptId)
            .single();

        if (attemptError && attemptError.code === '42703') {
            const retry = await supabase
                .from('student_attempts')
                .select('assigned_question_ids, exam_id')
                .eq('id', attemptId)
                .single();
            attempt = retry.data as any;
            attemptError = retry.error;
        }

        if (attemptError || !attempt) {
            return res.status(404).json({ error: 'Attempt not found' });
        }

        const assignedIds: string[] = Array.isArray(attempt.assigned_question_ids)
            ? attempt.assigned_question_ids
            : [];

        if (assignedIds.length === 0) {
            return res.status(200).json([]);
        }

        const { data: exam } = await supabase
            .from('exams')
            .select('option_randomization_enabled')
            .eq('id', attempt.exam_id)
            .single();

        const randomizeOptions = exam?.option_randomization_enabled !== undefined && exam?.option_randomization_enabled !== null
            ? Boolean(exam.option_randomization_enabled)
            : true;

        // Fetch the assigned questions (without the correct_option)
        const { data: questions, error: qError } = await supabase
            .from('questions')
            .select('id, question_text, option_a, option_b, option_c, option_d, marks, negative_marks')
            .in('id', assignedIds);

        if (qError) throw qError;

        const questionsById = new Map((questions || []).map(q => [q.id, q]));
        const formatted = formatQuestionsForClient({
            questionsById,
            assignedQuestionIds: assignedIds,
            assignedOptionOrders: (attempt as any).assigned_option_orders,
            attemptId,
            randomizeOptions,
        });

        res.status(200).json(formatted);

    } catch (err) {
        console.error('Get questions error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// Bulk save answers directly to Supabase via HTTP — the guaranteed reliable save path
export const saveAnswers = async (req: Request, res: Response) => {
    try {
        const attemptId = String(req.params.attemptId || '').trim();
        const { answers, lastQuestionIndex, deliveredNotifications } = (req.body || {}) as {
            answers: IncomingAnswerItem[];
            lastQuestionIndex?: number;
            deliveredNotifications?: number[];
        };

        const outcome = await persistAnswersForAttempt(attemptId, answers || [], {
            lastQuestionIndex,
            deliveredNotifications,
        });
        if (!outcome.ok) {
            return res.status(outcome.status).json({
                error: outcome.error,
                ...(outcome.terminal ? { terminal: true } : {}),
            });
        }

        return res.status(200).json({ success: true, saved: outcome.saved });
    } catch (err) {
        console.error('[saveAnswers] Error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

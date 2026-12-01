import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { StudentAttempt } from '@ew-exam-portal/shared';
import { validateAppVersion } from '../config/version';
import { joinExam as examJoinExam } from './examController';
import { formatQuestionsForClient } from '../utils/randomization';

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
        const { attemptId } = req.params;
        const { answers } = req.body as {
            answers: { questionId: string; selectedOption: string | null }[];
        };

        if (!attemptId || !answers || !Array.isArray(answers) || answers.length === 0) {
            return res.status(400).json({ error: 'Invalid payload' });
        }

        // Server-side validation for Lock Question Navigation
        const { data: attempt } = await supabase
            .from('student_attempts')
            .select('exam_id, assigned_question_ids')
            .eq('id', attemptId)
            .single();

        if (attempt?.exam_id) {
            const { data: exam } = await supabase
                .from('exams')
                .select('lock_question_navigation')
                .eq('id', attempt.exam_id)
                .single();

            if (exam?.lock_question_navigation) {
                const assignedIds: string[] = attempt.assigned_question_ids || [];
                if (assignedIds.length > 0) {
                    // Fetch existing answers from database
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
                            // Ensure all preceding questions have an answer (either saved in DB or present in batch)
                            for (let j = 0; j < qIndex; j++) {
                                const prevQId = assignedIds[j];
                                const hasPrev = answeredMap.has(prevQId) || (incomingMap.has(prevQId) && incomingMap.get(prevQId) !== null);
                                if (!hasPrev) {
                                    return res.status(403).json({
                                        error: 'Question navigation is locked. Questions must be answered sequentially.'
                                    });
                                }
                            }
                        }

                        // Prevent modifying a previous question if a subsequent question has already been answered
                        if (answeredMap.has(a.questionId) && a.selectedOption !== answeredMap.get(a.questionId)) {
                            let hasSubsequentAnswered = false;
                            for (let k = qIndex + 1; k < assignedIds.length; k++) {
                                if (answeredMap.has(assignedIds[k])) {
                                    hasSubsequentAnswered = true;
                                    break;
                                }
                            }
                            if (hasSubsequentAnswered) {
                                return res.status(403).json({
                                    error: 'Question navigation is locked. You cannot modify previous answers.'
                                });
                            }
                        }
                    }
                }
            }
        }

        const upsertPayload = answers.map(a => ({
            attempt_id: attemptId,
            question_id: a.questionId,
            selected_option: a.selectedOption,
            saved_at: new Date().toISOString(),
        }));

        const { error } = await supabase
            .from('student_answers')
            .upsert(upsertPayload, { onConflict: 'attempt_id, question_id' });

        if (error) {
            console.error('[saveAnswers] Supabase upsert error:', error);
            return res.status(500).json({ error: 'Failed to save answers' });
        }

        return res.status(200).json({ success: true, saved: answers.length });

    } catch (err) {
        console.error('[saveAnswers] Error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

import { Request, Response } from 'express';
import * as crypto from 'crypto';
import { supabase } from '../config/supabase';
import { liveExams } from '../socket';
import { finalizeAndSubmitAttempt } from './evaluationController';
import { REQUIRED_APP_VERSION, validateAppVersion } from '../config/version';
import {
    assignQuestionsForAttempt,
    formatQuestionsForClient,
    reconcileAttemptOptionOrders,
    sortQuestionsDeterministically,
} from '../utils/randomization';

// Bounded per-exam cache of recent question sequence signatures (avoids O(N^2) DB reads on join)
const examSequenceCache = new Map<string, string[][]>();

const hashSequence = (ids: readonly string[]): string =>
    crypto.createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 16);

const recordExamSequence = (examId: string, assignedQuestionIds: string[]) => {
    if (!assignedQuestionIds.length) return;
    let list = examSequenceCache.get(examId);
    if (!list) {
        list = [];
        examSequenceCache.set(examId, list);
    }
    list.push([hashSequence(assignedQuestionIds)]);
    if (list.length > 200) list.shift();
};

export const getAppVersionConfig = (_req: Request, res: Response) => {
    res.status(200).json({ requiredVersion: REQUIRED_APP_VERSION });
};

// Helper to check if exam code is unique
const isExamCodeUnique = async (code: string, excludeId?: string) => {
    let query = supabase.from('exams').select('id').eq('exam_code', code);
    if (excludeId) {
        query = query.neq('id', excludeId);
    }
    const { data } = await query;
    return !data || data.length === 0;
};

const OPTIONAL_EXAM_COLUMNS = [
    'qr_verification_enabled',
    'option_randomization_enabled',
    'lock_question_navigation',
];

const stripMissingExamColumn = (payload: Record<string, any>, error: any): boolean => {
    if (!error || error.code !== '42703') return false;
    for (const col of OPTIONAL_EXAM_COLUMNS) {
        if (col in payload && error.message?.includes(col)) {
            console.warn(`[DB] ${col} column not found on exams table, retrying without it`);
            delete payload[col];
            return true;
        }
    }
    let strippedAny = false;
    for (const col of OPTIONAL_EXAM_COLUMNS) {
        if (col in payload) {
            delete payload[col];
            strippedAny = true;
        }
    }
    return strippedAny;
};

export const createExam = async (req: Request, res: Response) => {
    try {
        const {
            title, description, exam_code, duration_minutes,
            cooldown_minutes, total_questions_pool, questions_to_display,
            randomization_enabled, option_randomization_enabled,
            qr_verification_enabled, show_results_to_students, lock_question_navigation
        } = req.body;

        // Basic validation
        if (!title || !exam_code || !duration_minutes) {
            return res.status(400).json({ error: 'Missing required fields: title, exam_code, duration_minutes' });
        }

        // Normalize and validate code
        const normalizedCode = String(exam_code || '').replace(/\s+/g, '').trim();
        if (!/^\d{4}$/.test(normalizedCode)) {
            return res.status(400).json({ error: 'Exam code must be exactly 4 digits' });
        }

        if (!(await isExamCodeUnique(normalizedCode))) {
            return res.status(400).json({ error: 'Exam code must be unique' });
        }

        const pool = Number(total_questions_pool) || 0;
        const toDisplay = questions_to_display ? Number(questions_to_display) : pool;

        const insertPayload: Record<string, any> = {
            title,
            description: description || null,
            exam_code: normalizedCode,
            duration_minutes: Number(duration_minutes),
            cooldown_minutes: Number(cooldown_minutes) || 0,
            total_questions_pool: pool,
            randomization_enabled: randomization_enabled !== undefined ? randomization_enabled : true,
            option_randomization_enabled: option_randomization_enabled !== undefined ? Boolean(option_randomization_enabled) : true,
            qr_verification_enabled: qr_verification_enabled !== undefined ? Boolean(qr_verification_enabled) : false,
            show_results_to_students: show_results_to_students !== undefined ? show_results_to_students : false,
            lock_question_navigation: lock_question_navigation !== undefined ? Boolean(lock_question_navigation) : false,
            created_by: (req as any).user?.id || null,
            status: 'DRAFT',
            start_time: new Date().toISOString(), // Dummy value to satisfy DB NOT NULL constraint. Overwritten when exam starts.
        };
        // Only include questions_to_display if we have a non-zero value
        // This avoids Supabase JS stripping falsy 0
        insertPayload['questions_to_display'] = toDisplay > 0 ? toDisplay : pool > 0 ? pool : 1;

        let { data, error } = await supabase.from('exams').insert([insertPayload]).select().single();

        while (stripMissingExamColumn(insertPayload, error)) {
            const retry = await supabase.from('exams').insert([insertPayload]).select().single();
            data = retry.data;
            error = retry.error;
        }

        if (error) {
            console.error('Supabase insert error:', error);
            return res.status(400).json({ error: error.message });
        }

        res.status(201).json(data);
    } catch (err) {
        console.error('Create exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getExams = async (req: Request, res: Response) => {
    try {
        const { data, error } = await supabase
            .from('exams')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.status(200).json(data);
    } catch (err) {
        console.error('Get exams error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getExam = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase.from('exams').select('*').eq('id', id).single();
        if (error) throw error;
        res.status(200).json(data);
    } catch (err) {
        console.error('Get exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const publishExam = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;

        // Check if there are enough questions
        const { count, error: qError } = await supabase
            .from('questions')
            .select('*', { count: 'exact', head: true })
            .eq('exam_id', id);

        if (qError) throw qError;

        const { data: examData } = await supabase.from('exams').select('total_questions_pool').eq('id', id).single();

        if (count === null || count < (examData?.total_questions_pool || 0)) {
            return res.status(400).json({ error: 'Not enough questions added to meet the question pool size' });
        }

        const { data, error } = await supabase
            .from('exams')
            .update({ status: 'PUBLISHED', updated_at: new Date().toISOString() })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;

        res.status(200).json(data);
    } catch (err) {
        console.error('Publish exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getStats = async (req: Request, res: Response) => {
    try {
        const { count: totalExams } = await supabase.from('exams').select('*', { count: 'exact', head: true });
        const { count: activeExams } = await supabase.from('exams').select('*', { count: 'exact', head: true }).eq('status', 'PUBLISHED');
        
        // Mock data for candidates and completion rate as we might not have full tables yet
        // In a real app, query `exam_attempts` or similar
        const stats = {
            totalExams: totalExams || 0,
            activeExams: activeExams || 0,
            totalCandidates: 142, // Mocked
            completionRate: 85, // Mocked percentage
        };

        res.status(200).json(stats);
    } catch (err) {
        console.error('Get stats error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const addQuestions = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { questions } = req.body;

        if (!questions || !Array.isArray(questions)) {
            return res.status(400).json({ error: 'Questions must be an array' });
        }

        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('status')
            .eq('id', id)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found' });
        }

        if (exam.status !== 'DRAFT') {
            return res.status(403).json({ error: 'Cannot modify questions for a published or active exam' });
        }

        const { error: deleteError } = await supabase.from('questions').delete().eq('exam_id', id);
        if (deleteError) throw deleteError;

        if (questions.length === 0) {
            return res.status(200).json({ message: 'Questions cleared successfully' });
        }

        const optionLetters = ['A', 'B', 'C', 'D'];

        const questionsToInsert = questions.map((q: any, idx: number) => {
            const options: any[] = q.options || [];
            const correctIndex = options.findIndex((o: any) => o.isCorrect === true);
            const correctOption = correctIndex >= 0 ? optionLetters[correctIndex] : 'A';

            return {
                exam_id: id,
                question_text: q.text || q.question_text || 'Untitled question',
                option_a: options[0]?.text || '',
                option_b: options[1]?.text || '',
                option_c: options[2]?.text || null,
                option_d: options[3]?.text || null,
                correct_option: correctOption,
                marks: Number(q.marks) || 1,
                negative_marks: Number(q.negativeMarks) || 0,
                order_index: q.order_index !== undefined ? Number(q.order_index) : idx,
            };
        });

        const { data, error } = await supabase.from('questions').insert(questionsToInsert).select();

        if (error) {
            console.error('Add questions DB error:', error);
            return res.status(400).json({ error: error.message });
        }

        await supabase.from('exams')
            .update({ total_questions_pool: questions.length, questions_to_display: questions.length })
            .eq('id', id);

        res.status(200).json(data);
    } catch (err) {
        console.error('Add questions error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getExamQuestions = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase.from('questions').select('*').eq('exam_id', id).order('order_index');
        if (error) throw error;
        res.status(200).json(data);
    } catch (err) {
        console.error('Get questions error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const updateExam = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const updates = { ...req.body };
        let { data, error } = await supabase.from('exams').update(updates).eq('id', id).select().single();

        while (stripMissingExamColumn(updates, error)) {
            const retry = await supabase.from('exams').update(updates).eq('id', id).select().single();
            data = retry.data;
            error = retry.error;
        }

        if (error) {
            console.error('Update exam error:', error);
            return res.status(400).json({ error: error.message });
        }
        res.status(200).json(data);
    } catch (err) {
        console.error('Update exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getResults = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;

        const { data, error } = await supabase
            .from('student_attempts')
            .select(`
                id, student_name, roll_number, status, submission_time, created_at, assigned_question_ids,
                exam:exams(title, exam_code, duration_minutes),
                result:results(final_score, total_marks, percentage, correct_count, wrong_count, skipped_count)
            `)
            .eq('exam_id', id)
            .order('submission_time', { ascending: false });

        if (error) throw error;

        // Map the relation to what the frontend expects
        const formatted = data.map((attempt: any) => {
            const resData = attempt.result?.[0] || attempt.result || {};
            const correctCount = resData.correct_count ?? 0;
            const wrongCount = resData.wrong_count ?? 0;
            const skippedCount = resData.skipped_count ?? 0;
            const attempted = correctCount + wrongCount;
            const score = resData.final_score !== undefined ? Number(resData.final_score) : 0;

            let totalMarks = Number(resData.total_marks || 0);
            const assignedCount = attempt.assigned_question_ids?.length || 0;

            // Fix corrupted total_marks: fallback to assigned_question_ids length if total_marks is 0 or equal to score when assignedCount is greater
            if ((totalMarks === 0 || (totalMarks === score && assignedCount > totalMarks)) && assignedCount > 0) {
                totalMarks = assignedCount;
            }

            const percentage = totalMarks > 0 
                ? Number(((score / totalMarks) * 100).toFixed(2)) 
                : (resData.percentage !== undefined ? Number(resData.percentage) : 0);

            return {
                ...attempt,
                score,
                total_marks: totalMarks,
                percentage,
                correct_count: correctCount,
                wrong_count: wrongCount,
                skipped_count: skippedCount,
                attempted,
                submitted_at: attempt.submission_time
            };
        });

        res.status(200).json(formatted);
    } catch (err) {
        console.error('Get results error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getAllResults = async (req: Request, res: Response) => {
    try {
        const parsedLimit = Number(req.query.limit);
        const parsedOffset = Number(req.query.offset);
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 2000) : 1000;
        const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

        const { data, error } = await supabase
            .from('student_attempts')
            .select(`
                id, student_name, roll_number, status, submission_time, assigned_question_ids,
                exam:exams(id, title, exam_code),
                result:results(final_score, total_marks, percentage, correct_count, wrong_count, skipped_count)
            `)
            .in('status', ['SUBMITTED', 'FORCE_SUBMITTED', 'ENDED_BY_ADMIN', 'AUTO_SUBMITTED'])
            .order('submission_time', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) throw error;

        // Map the relation to what the frontend expects
        const formatted = data.map((attempt: any) => {
            const resData = attempt.result?.[0] || attempt.result || {};
            const correctCount = resData.correct_count ?? 0;
            const wrongCount = resData.wrong_count ?? 0;
            const skippedCount = resData.skipped_count ?? 0;
            const attempted = correctCount + wrongCount;
            const score = resData.final_score !== undefined ? Number(resData.final_score) : 0;

            let totalMarks = Number(resData.total_marks || 0);
            const assignedCount = attempt.assigned_question_ids?.length || 0;

            // Fix corrupted total_marks: fallback to assigned_question_ids length if total_marks is 0 or equal to score when assignedCount is greater
            if ((totalMarks === 0 || (totalMarks === score && assignedCount > totalMarks)) && assignedCount > 0) {
                totalMarks = assignedCount;
            }

            const percentage = totalMarks > 0 
                ? Number(((score / totalMarks) * 100).toFixed(2)) 
                : (resData.percentage !== undefined ? Number(resData.percentage) : 0);

            return {
                ...attempt,
                score,
                total_marks: totalMarks,
                percentage,
                correct_count: correctCount,
                wrong_count: wrongCount,
                skipped_count: skippedCount,
                attempted,
                submitted_at: attempt.submission_time
            };
        });

        res.status(200).json(formatted);
    } catch (err) {
        console.error('Get all results error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getLiveMonitoring = async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id);
        let { data: dbExam, error: examErr } = await supabase
            .from('exams')
            .select('id, title, exam_code, start_time, duration_minutes, status, qr_verification_enabled')
            .eq('id', id)
            .single();
        if (examErr && examErr.code === '42703') {
            const retry = await supabase
                .from('exams')
                .select('id, title, exam_code, start_time, duration_minutes, status')
                .eq('id', id)
                .single();
            dbExam = retry.data as any;
            examErr = retry.error;
        }

        if (examErr || !dbExam) {
            return res.status(404).json({ error: 'Exam not found' });
        }

        let { data: attempts, error: attErr } = await supabase
            .from('student_attempts')
            .select('id, student_name, roll_number, socket_id, join_time, created_at, status, submit_reason, verification_status')
            .eq('exam_id', id)
            .order('created_at', { ascending: true });
        if (attErr && attErr.code === '42703') {
            const retry = await supabase
                .from('student_attempts')
                .select('id, student_name, roll_number, socket_id, join_time, created_at, status, submit_reason')
                .eq('exam_id', id)
                .order('created_at', { ascending: true });
            attempts = retry.data as any;
            attErr = retry.error;
        }

        if (attErr) throw attErr;

        const memExam = liveExams.get(id);
        const nowMs = Date.now();
        const shouldHydrateAnswers = !memExam || !memExam.answersHydratedAt || (nowMs - memExam.answersHydratedAt > 30000);

        const attemptIds = (attempts || []).map(a => a.id);
        const answerSets = new Map<string, Set<string>>();
        if (attemptIds.length > 0 && shouldHydrateAnswers) {
            const { data: ansData } = await supabase
                .from('student_answers')
                .select('attempt_id, question_id')
                .in('attempt_id', attemptIds)
                .not('selected_option', 'is', null);

            if (ansData) {
                for (const ans of ansData) {
                    let set = answerSets.get(ans.attempt_id);
                    if (!set) {
                        set = new Set<string>();
                        answerSets.set(ans.attempt_id, set);
                    }
                    if (ans.question_id) set.add(ans.question_id);
                }
            }
            if (memExam) {
                memExam.answersHydratedAt = nowMs;
            }
        }

        const students = (attempts || []).map(a => {
            const memStudent = memExam?.students.get(a.id);
            const dbCount = answerSets.get(a.id)?.size || 0;
            const answered = shouldHydrateAnswers
                ? Math.max(dbCount, memStudent?.answered || 0)
                : (memStudent?.answered || 0);

            // Hydrate memory map lazily when re-synced
            if (memStudent && shouldHydrateAnswers && answerSets.has(a.id)) {
                memStudent.answeredQuestionIds = answerSets.get(a.id);
                memStudent.answered = answered;
            }

            const label = a.submit_reason === 'network_lost' ? 'Network Lost' :
                          a.submit_reason === 'app_closed' ? 'App Closed' :
                          a.submit_reason === 'timeout' ? 'Time Expired' :
                          (a.submit_reason && a.submit_reason !== 'normal' ? a.submit_reason : undefined);

            const resolvedStatus = ['SUBMITTED', 'FORCE_SUBMITTED', 'AUTO_SUBMITTED', 'ENDED_BY_ADMIN'].includes(a.status)
                ? a.status
                : (memStudent?.status || a.status);

            return {
                attemptId: a.id,
                name: a.student_name,
                rollNumber: a.roll_number,
                socketId: memStudent?.socketId || a.socket_id,
                joinedAt: a.join_time || a.created_at,
                status: resolvedStatus,
                verificationStatus: memStudent?.verificationStatus || (a as any).verification_status || 'NOT_REQUIRED',
                answered,
                reasonLabel: label
            };
        });

        res.status(200).json({
            examId: dbExam.id,
            examCode: dbExam.exam_code,
            startedAt: dbExam.start_time,
            status: dbExam.status,
            qrVerificationEnabled: Boolean((dbExam as any).qr_verification_enabled),
            students
        });
    } catch (err) {
        console.error('Get live monitoring error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const deleteExam = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        // Delete questions first (FK constraint)
        await supabase.from('questions').delete().eq('exam_id', id);
        // Delete attempts if any
        await supabase.from('student_attempts').delete().eq('exam_id', id);
        // Delete the exam
        const { error } = await supabase.from('exams').delete().eq('id', id);
        if (error) {
            console.error('Delete exam error:', error);
            return res.status(400).json({ error: error.message });
        }
        res.status(200).json({ message: 'Exam deleted successfully' });
    } catch (err) {
        console.error('Delete exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const addSingleQuestion = async (req: Request, res: Response) => {
    try {
        const { id } = req.params;
        const q = req.body;

        if (!q || !q.text) {
            return res.status(400).json({ error: 'Question text is required' });
        }

        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('status')
            .eq('id', id)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found' });
        }

        if (exam.status !== 'DRAFT') {
            return res.status(403).json({ error: 'Cannot modify questions for a published or active exam' });
        }

        const options: any[] = q.options || [];
        const optionLetters = ['A', 'B', 'C', 'D'];
        const correctIndex = options.findIndex((o: any) => o.isCorrect === true);
        const correctOption = correctIndex >= 0 ? optionLetters[correctIndex] : 'A';

        const payload = {
            exam_id: id,
            question_text: q.text,
            option_a: options[0]?.text || '',
            option_b: options[1]?.text || '',
            option_c: options[2]?.text || null,
            option_d: options[3]?.text || null,
            correct_option: correctOption,
            marks: Number(q.marks) || 1,
            negative_marks: Number(q.negativeMarks) || 0,
        };

        const { data, error } = await supabase.from('questions').insert(payload).select().single();
        if (error) {
            console.error('Add single question error:', error);
            return res.status(400).json({ error: error.message });
        }

        // Update pool count
        const { count } = await supabase.from('questions').select('*', { count: 'exact', head: true }).eq('exam_id', id);
        if (count !== null) {
            await supabase.from('exams').update({ total_questions_pool: count, questions_to_display: count }).eq('id', id);
        }

        res.status(201).json(data);
    } catch (err) {
        console.error('Add single question error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const deleteSingleQuestion = async (req: Request, res: Response) => {
    try {
        const { id, qid } = req.params;

        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('status')
            .eq('id', id)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found' });
        }

        if (exam.status !== 'DRAFT') {
            return res.status(403).json({ error: 'Cannot modify questions for a published or active exam' });
        }

        const { error } = await supabase.from('questions').delete().eq('id', qid).eq('exam_id', id);
        if (error) return res.status(400).json({ error: error.message });

        // Update pool count
        const { count } = await supabase.from('questions').select('*', { count: 'exact', head: true }).eq('exam_id', id);
        if (count !== null) {
            await supabase.from('exams').update({ total_questions_pool: count, questions_to_display: count }).eq('id', id);
        }

        res.status(200).json({ message: 'Question deleted' });
    } catch (err) {
        console.error('Delete single question error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── PUBLIC: Validate exam code (Step 1 of student login) ────────────────────
export const validateExam = async (req: Request, res: Response) => {
    try {
        const examCode = String(req.params.examCode).replace(/\s+/g, '').trim();
        let { data: exam, error } = await supabase
            .from('exams')
            .select('id, title, exam_code, duration_minutes, status, qr_verification_enabled')
            .eq('exam_code', examCode)
            .single();
        if (error && error.code === '42703') {
            const retry = await supabase
                .from('exams')
                .select('id, title, exam_code, duration_minutes, status')
                .eq('exam_code', examCode)
                .single();
            exam = retry.data as any;
            error = retry.error;
        }

        if (error || !exam) {
            return res.status(404).json({ error: 'Exam not found. Please check the exam code.' });
        }
        if (exam.status === 'DRAFT') {
            return res.status(403).json({ error: 'This exam has not been published yet.' });
        }
        if (exam.status === 'ENDED') {
            return res.status(403).json({ error: 'This exam has already ended.' });
        }
        if (exam.status === 'PUBLISHED') {
            return res.status(403).json({ error: 'Exam has not started yet. Please wait for your teacher to start it.' });
        }

        res.status(200).json({
            id: exam.id,
            title: exam.title,
            exam_code: exam.exam_code,
            duration_minutes: exam.duration_minutes,
            qr_verification_enabled: Boolean((exam as any).qr_verification_enabled),
        });
    } catch (err) {
        console.error('Validate exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── ADMIN: Grant re-attempt to a student ────────────────────────────────────
export const grantReattempt = async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id); // exam id
        const { rollNumber } = req.body;

        if (!rollNumber) {
            return res.status(400).json({ error: 'rollNumber is required' });
        }

        // Delete existing attempt (cascade deletes answers and results)
        const { error } = await supabase
            .from('student_attempts')
            .delete()
            .eq('exam_id', id)
            .eq('roll_number', rollNumber.trim());

        if (error) {
            console.error('Grant reattempt error:', error);
            return res.status(400).json({ error: error.message });
        }

        // Clean up in-memory live map if present
        const exam = liveExams.get(id);
        if (exam) {
            for (const [attId, s] of exam.students) {
                if (s.rollNumber === rollNumber.trim()) {
                    exam.students.delete(attId);
                }
            }
        }

        res.status(200).json({ message: 'Re-attempt granted. Student can now join again.' });
    } catch (err) {
        console.error('Grant reattempt error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── ADMIN: Resume exam for a student ────────────────────────────────────────
export const resumeExam = async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id); // exam id
        const { rollNumber } = req.body;

        if (!rollNumber) {
            return res.status(400).json({ error: 'rollNumber is required' });
        }

        // Find existing attempt
        const { data: attempt, error: findErr } = await supabase
            .from('student_attempts')
            .select('*')
            .eq('exam_id', id)
            .eq('roll_number', rollNumber.trim())
            .single();

        if (findErr || !attempt) {
            return res.status(404).json({ error: 'Student attempt not found.' });
        }

        // 1. Delete previous row in results table so re-evaluation will generate fresh marks on next submission
        await supabase
            .from('results')
            .delete()
            .eq('attempt_id', attempt.id);

        // 2. Fetch exam duration to compute time remaining
        const { data: examData } = await supabase
            .from('exams')
            .select('duration_minutes')
            .eq('id', id)
            .single();

        const durationSec = ((examData?.duration_minutes) || 30) * 60;
        let adjustedStartTime = new Date().toISOString();

        if (attempt.start_time) {
            const startMs = new Date(attempt.start_time).getTime();
            const lastActive = attempt.submission_time 
                ? new Date(attempt.submission_time).getTime() 
                : new Date(attempt.updated_at || attempt.created_at).getTime();
            const usedSec = Math.max(0, Math.floor((lastActive - startMs) / 1000));
            // Student gets to continue with remaining time (give at least 60 seconds if they resume)
            const clampedUsedSec = Math.min(usedSec, Math.max(0, durationSec - 60));
            adjustedStartTime = new Date(Date.now() - (clampedUsedSec * 1000)).toISOString();
        }

        // 3. Reset status to WAITING and adjust start_time so remaining time is preserved
        const { error: updateErr } = await supabase
            .from('student_attempts')
            .update({ 
                status: 'WAITING',
                submission_time: null,
                submit_reason: null,
                start_time: adjustedStartTime
            })
            .eq('id', attempt.id);

        if (updateErr) {
            console.error('Resume exam error:', updateErr);
            return res.status(400).json({ error: updateErr.message });
        }

        // Update in-memory live map
        const liveExam = liveExams.get(id);
        if (liveExam) {
            const student = liveExam.students.get(attempt.id);
            if (student) {
                student.status = 'WAITING';
                student.reasonLabel = undefined;
            }
        }

        res.status(200).json({ message: 'Exam resumed. Student can now rejoin and continue.' });
    } catch (err) {
        console.error('Resume exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};

// ─── PUBLIC: Student joins an exam ───────────────────────────────────────────
export const joinExam = async (req: Request, res: Response) => {
    try {
        const { exam_code, student_name, roll_number, department, app_version } = req.body;
        const normalizedCode = String(exam_code || '').replace(/\s+/g, '').trim();

        if (!normalizedCode || !student_name || !roll_number) {
            return res.status(400).json({ error: 'exam_code, student_name and roll_number are required' });
        }

        // Validate application version
        const versionCheck = validateAppVersion(app_version);
        if (!versionCheck.valid) {
            return res.status(400).json({
                error: 'Application Update Required',
                details: `Your application version is outdated or not supported for this examination. Required version: ${versionCheck.requiredVersion}. Installed version: ${versionCheck.clientVersion}. Please contact your examination administrator to get the latest application setup.`,
                required_version: versionCheck.requiredVersion,
                installed_version: versionCheck.clientVersion
            });
        }

        // Look up exam
        const { data: exam, error: examErr } = await supabase
            .from('exams')
            .select('*')
            .eq('exam_code', normalizedCode)
            .single();

        if (examErr || !exam) {
            return res.status(404).json({ error: 'Exam not found. Check the exam code.' });
        }

        if (exam.status === 'DRAFT') {
            return res.status(403).json({ error: 'This exam has not been published yet.' });
        }

        if (exam.status === 'ENDED') {
            return res.status(403).json({ error: 'This exam has already ended.' });
        }

        // Must be ACTIVE to join (teacher must have clicked Start)
        if (exam.status === 'PUBLISHED') {
            return res.status(403).json({ error: 'Exam has not started yet. Please wait for the teacher to start the exam.' });
        }

        // Exam is ACTIVE — students can join freely, no cooldown window

        // Fetch full exam question pool deterministically (NEVER slice before checking existingAttempt)
        const { data: rawQuestions, error: qErr } = await supabase
            .from('questions')
            .select('id, question_text, option_a, option_b, option_c, option_d, marks, negative_marks, order_index, created_at')
            .eq('exam_id', exam.id)
            .order('order_index', { ascending: true })
            .order('created_at', { ascending: true })
            .order('id', { ascending: true });
        if (qErr) throw qErr;

        const allQuestions = sortQuestionsDeterministically(rawQuestions || []);
        if (allQuestions.length === 0) {
            return res.status(400).json({ error: 'This exam has no questions yet. Contact your teacher.' });
        }

        const questionsById = new Map<string, Record<string, any>>(
            allQuestions.map(q => [q.id, q])
        );

        const randomizeQuestions = Boolean(exam.randomization_enabled);
        const randomizeOptions = exam.option_randomization_enabled !== undefined && exam.option_randomization_enabled !== null
            ? Boolean(exam.option_randomization_enabled)
            : true;

        let attemptId: string | null = null;
        let assignedQuestionIds: string[] = [];
        let assignedOptionOrders: Record<string, string[]> = {};
        const totalDurationSec = (Number(exam.duration_minutes) || 30) * 60;
        let remainingSeconds = totalDurationSec;
        let isExistingAttempt = false;

        // Helper to recover/hydrate an existing attempt deterministically without reshuffling
        const loadExistingAttempt = async (attempt: any) => {
            if (['SUBMITTED', 'FORCE_SUBMITTED', 'AUTO_SUBMITTED'].includes(attempt.status)) {
                return { blockedStatus: 403, blockedError: 'You have already submitted this exam.' };
            }
            if (attempt.status === 'ENDED_BY_ADMIN') {
                return { blockedStatus: 403, blockedError: 'Your exam was ended by the admin.' };
            }

            isExistingAttempt = true;
            attemptId = attempt.id;

            // Calculate remaining seconds accurately based on attempt's own start_time (NO extra free seconds after expiry)
            if (attempt.start_time) {
                const startMs = new Date(attempt.start_time).getTime();
                const usedSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
                const rawRemaining = totalDurationSec - usedSec;
                if (rawRemaining <= 0) {
                    await finalizeAndSubmitAttempt({
                        attemptId: attempt.id,
                        examId: exam.id,
                        reason: 'timeout',
                    });
                    return {
                        blockedStatus: 403,
                        blockedError: 'Your allotted examination time has expired and your attempt has been submitted.',
                    };
                }
                remainingSeconds = rawRemaining;
            } else {
                const nowISO = new Date().toISOString();
                await supabase.from('student_attempts')
                    .update({ start_time: nowISO })
                    .eq('id', attemptId);
                remainingSeconds = totalDurationSec;
            }

            const rawAssignedIds = Array.isArray(attempt.assigned_question_ids)
                ? (attempt.assigned_question_ids as string[]).filter(id => questionsById.has(id))
                : [];

            let needsUpdate = false;
            const updatePayload: Record<string, any> = {};
            let candidateOptionOrders = attempt.assigned_option_orders;

            if (rawAssignedIds.length > 0) {
                assignedQuestionIds = rawAssignedIds;
            } else {
                // First Start Exam after QR verification OR admin restart — initialize randomized questions once
                let existingQuestionOrders: string[][] = examSequenceCache.get(exam.id) || [];
                if (randomizeQuestions && existingQuestionOrders.length === 0 && allQuestions.length <= 10) {
                    const { data: priorAttempts } = await supabase
                        .from('student_attempts')
                        .select('assigned_question_ids')
                        .eq('exam_id', exam.id)
                        .limit(50);
                    if (priorAttempts) {
                        existingQuestionOrders = priorAttempts
                            .map((a: any) => a.assigned_question_ids)
                            .filter((ids: any) => Array.isArray(ids) && ids.length > 0);
                    }
                }
                const init = assignQuestionsForAttempt({
                    allQuestions,
                    questionsToDisplay: exam.questions_to_display,
                    randomizeQuestions,
                    randomizeOptions,
                    existingQuestionOrders,
                });
                assignedQuestionIds = init.assignedQuestionIds;
                candidateOptionOrders = init.assignedOptionOrders;
                if (randomizeQuestions) {
                    recordExamSequence(exam.id, assignedQuestionIds);
                }
                updatePayload.assigned_question_ids = assignedQuestionIds;
                updatePayload.assigned_option_orders = candidateOptionOrders;
                needsUpdate = true;
            }

            const reconciled = reconcileAttemptOptionOrders({
                questionsById,
                assignedQuestionIds,
                persistedOptionOrders: candidateOptionOrders,
                randomizeOptions,
            });
            assignedOptionOrders = reconciled.optionOrders;

            if (reconciled.changed) {
                updatePayload.assigned_option_orders = assignedOptionOrders;
                needsUpdate = true;
            }

            if (needsUpdate && attemptId) {
                const { error: updErr } = await supabase
                    .from('student_attempts')
                    .update(updatePayload)
                    .eq('id', attemptId);
                // Graceful fallback if assigned_option_orders column has not been migrated yet
                if (updErr && updErr.code === '42703' && 'assigned_option_orders' in updatePayload) {
                    delete updatePayload.assigned_option_orders;
                    if (Object.keys(updatePayload).length > 0) {
                        await supabase.from('student_attempts').update(updatePayload).eq('id', attemptId);
                    }
                }
            }

            return null;
        };

        // Check if this student already has an attempt for this exam
        const { data: existingAttempt } = await supabase
            .from('student_attempts')
            .select('*')
            .eq('exam_id', exam.id)
            .eq('roll_number', roll_number.trim())
            .single();

        // Server-enforced QR verification gate when enabled on this exam
        if (exam.qr_verification_enabled) {
            if (!existingAttempt) {
                return res.status(403).json({
                    error: 'QR verification is required before starting this examination.',
                    qr_verification_required: true,
                    verification_status: 'PENDING',
                });
            }
            if (existingAttempt.verification_status !== 'APPROVED') {
                const verStatus = existingAttempt.verification_status || 'PENDING';
                const msg = verStatus === 'REJECTED'
                    ? 'Your QR verification was rejected by the invigilator. Contact your invigilator or administrator.'
                    : verStatus === 'EXPIRED'
                        ? 'Your QR verification has expired. Contact your invigilator or administrator.'
                        : 'Invigilator approval is required before starting this examination.';
                return res.status(403).json({
                    error: msg,
                    qr_verification_required: true,
                    verification_status: verStatus,
                });
            }
        }

        if (existingAttempt) {
            const blocked = await loadExistingAttempt(existingAttempt);
            if (blocked) {
                return res.status(blocked.blockedStatus).json({ error: blocked.blockedError });
            }
        } else {
            // Fresh attempt (First time, or after Admin granted Re-attempt)
            // Use bounded in-memory sequence cache (only hydrating from DB on cold cache for tiny quizzes)
            let existingQuestionOrders: string[][] = examSequenceCache.get(exam.id) || [];
            if (randomizeQuestions && existingQuestionOrders.length === 0 && allQuestions.length <= 10) {
                const { data: priorAttempts } = await supabase
                    .from('student_attempts')
                    .select('assigned_question_ids')
                    .eq('exam_id', exam.id)
                    .limit(50);
                if (priorAttempts) {
                    existingQuestionOrders = priorAttempts
                        .map((a: any) => a.assigned_question_ids)
                        .filter((ids: any) => Array.isArray(ids) && ids.length > 0);
                }
            }

            const generated = assignQuestionsForAttempt({
                allQuestions,
                questionsToDisplay: exam.questions_to_display,
                randomizeQuestions,
                randomizeOptions,
                existingQuestionOrders,
            });
            assignedQuestionIds = generated.assignedQuestionIds;
            assignedOptionOrders = generated.assignedOptionOrders;
            if (randomizeQuestions) {
                recordExamSequence(exam.id, assignedQuestionIds);
            }

            const nowISO = new Date().toISOString();
            const attemptInsert: Record<string, any> = {
                exam_id: exam.id,
                student_name: student_name.trim(),
                roll_number: roll_number.trim(),
                department: department ? department.trim() : null,
                status: 'WAITING',
                start_time: nowISO,
                assigned_question_ids: assignedQuestionIds,
                assigned_option_orders: assignedOptionOrders,
            };

            let { data: attempt, error: attErr } = await supabase
                .from('student_attempts')
                .insert(attemptInsert)
                .select('*')
                .single();

            // Graceful fallback if assigned_option_orders column has not been migrated yet
            if (attErr && attErr.code === '42703' && 'assigned_option_orders' in attemptInsert) {
                console.warn('[DB] assigned_option_orders column not found on student_attempts, retrying insert without it');
                delete attemptInsert.assigned_option_orders;
                const retry = await supabase
                    .from('student_attempts')
                    .insert(attemptInsert)
                    .select('*')
                    .single();
                attempt = retry.data;
                attErr = retry.error;
            }

            // Concurrency guard: if two simultaneous requests raced for the same (exam_id, roll_number)
            if (attErr && attErr.code === '23505') {
                const { data: winnerAttempt } = await supabase
                    .from('student_attempts')
                    .select('*')
                    .eq('exam_id', exam.id)
                    .eq('roll_number', roll_number.trim())
                    .single();

                if (winnerAttempt) {
                    const blocked = await loadExistingAttempt(winnerAttempt);
                    if (blocked) {
                        return res.status(blocked.blockedStatus).json({ error: blocked.blockedError });
                    }
                    attempt = winnerAttempt;
                    attErr = null;
                }
            }

            if (attErr || !attempt) {
                console.error('Create attempt DB error:', JSON.stringify(attErr));
                return res.status(500).json({
                    error: attErr?.message || 'Failed to register your attempt. Try again.',
                    details: attErr?.details || null,
                });
            }

            attemptId = attempt.id;
            if (!isExistingAttempt) {
                remainingSeconds = totalDurationSec;
            }
        }

        // Fetch existing answers if this is a reconnect or resuming attempt
        let existingAnswersMap: Record<string, string> = {};
        if (isExistingAttempt && attemptId) {
            const { data: dbAnswers } = await supabase
                .from('student_answers')
                .select('question_id, selected_option')
                .eq('attempt_id', attemptId);
            if (dbAnswers) {
                for (const ans of dbAnswers) {
                    if (ans.question_id && ans.selected_option) {
                        existingAnswersMap[ans.question_id] = ans.selected_option;
                    }
                }
            }
        }

        const formattedQuestions = formatQuestionsForClient({
            questionsById,
            assignedQuestionIds,
            assignedOptionOrders,
            attemptId: attemptId!,
            randomizeOptions,
        });

        // Return everything the student client needs (without answer keys)
        res.status(200).json({
            attemptId: attemptId,
            remaining_seconds: remainingSeconds,
            existingAnswers: existingAnswersMap,
            answers: existingAnswersMap,
            exam: {
                id: exam.id,
                title: exam.title,
                exam_code: exam.exam_code,
                duration_minutes: exam.duration_minutes,
                show_results_to_students: exam.show_results_to_students,
                lock_question_navigation: Boolean(exam.lock_question_navigation),
                randomization_enabled: randomizeQuestions,
                option_randomization_enabled: randomizeOptions,
                start_time: exam.start_time,
            },
            questions: formattedQuestions,
        });
    } catch (err) {
        console.error('Join exam error:', err);
        res.status(500).json({ error: 'Internal server error' });
    }
};


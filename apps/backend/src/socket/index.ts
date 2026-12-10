import { Server, Socket } from 'socket.io';
import * as jwt from 'jsonwebtoken';
import { supabase } from '../config/supabase';
import { getJwtSecret } from '../config/secrets';
import { finalizeAndSubmitAttempt } from '../controllers/evaluationController';
import { recordSecurityEvent, IncomingSecurityEventPayload } from '../controllers/securityController';
import { validateAppVersion } from '../config/version';
import { verifySubscribeSignature } from '../utils/qrVerification';

const TERMINAL_ATTEMPT_STATUSES = new Set([
    'SUBMITTED',
    'FORCE_SUBMITTED',
    'AUTO_SUBMITTED',
    'ENDED_BY_ADMIN',
]);

export interface LiveStudentEntry {
    attemptId: string;
    name: string;
    rollNumber: string;
    socketId: string;
    joinedAt: string;
    status: string;
    verificationStatus?: string;
    answered: number;
    answeredQuestionIds?: Set<string>;
    reasonLabel?: string;
}

export interface LiveExamEntry {
    examId: string;
    examCode: string;
    startedAt: string;
    answersHydratedAt?: number;
    students: Map<string, LiveStudentEntry>;
}

// Track active exams and connected students in memory for speed
// Keyed by examId
export const liveExams: Map<string, LiveExamEntry> = new Map();

let ioInstance: Server | null = null;

const getReasonLabel = (reason?: string | null): string | undefined => {
    if (!reason || reason === 'normal') return undefined;
    if (reason === 'network_lost') return 'Network Lost';
    if (reason === 'app_closed') return 'App Closed';
    if (reason === 'timeout') return 'Time Expired';
    return reason;
};

/**
 * Bounded-concurrency runner for database-heavy bulk termination.
 */
async function runWithConcurrency<T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T) => Promise<void>
): Promise<void> {
    if (items.length === 0) return;
    let index = 0;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    const workers = Array.from({ length: limit }, async () => {
        while (index < items.length) {
            const current = items[index++];
            try {
                await worker(current);
            } catch (err) {
                console.error('[CONCURRENCY_WORKER] Task failed cleanly:', err);
            }
        }
    });
    await Promise.all(workers);
}

export const emitQrStatusToAttempt = (
    attemptId: string,
    payload: {
        attemptId: string;
        verificationId: string;
        status: string;
        scannedAt?: string | null;
        decidedAt?: string | null;
        qrToken?: string | null;
        expiresAt?: string | null;
    }
) => {
    ioInstance?.to(`qr_attempt:${attemptId}`).emit('qr:status', payload);
};

export const emitQrExamEnded = (examId: string) => {
    ioInstance?.to(`qr_exam:${examId}`).emit('qr:exam_ended', { examId });
};

export const emitQrStatusToMonitor = (
    examId: string,
    payload: {
        attemptId: string;
        verificationStatus: string;
        name?: string;
        rollNumber?: string;
    }
) => {
    ioInstance?.to(`monitor:${examId}`).emit('student_qr_update', payload);
};

export const isAttemptQrSocketConnected = (attemptId: string): boolean => {
    const room = ioInstance?.sockets?.adapter?.rooms?.get(`qr_attempt:${attemptId}`);
    return Boolean(room && room.size > 0);
};

export const emitSecurityAlertToMonitor = (examId: string, alert: any) => {
    ioInstance?.to(`monitor:${examId}`).emit('security_alert', alert);
};

export const emitSecurityAlertAckToMonitor = (
    examId: string,
    payload: { alertId: string; acknowledgedAt: string; acknowledgedBy: string | null }
) => {
    ioInstance?.to(`monitor:${examId}`).emit('security_alert_acknowledged', payload);
};

/**
 * Keeps in-memory monitoring progress accurate directly from HTTP saveAnswers
 * so getLiveMonitoring doesn't have to pull every student_answers row every 4s.
 */
export const updateLiveStudentAnswers = (
    examId: string,
    attemptId: string,
    answers: { questionId: string; selectedOption: string | null }[]
) => {
    const exam = liveExams.get(examId);
    if (!exam) return;
    const student = exam.students.get(attemptId);
    if (!student) return;

    if (student.answeredQuestionIds) {
        for (const a of answers) {
            if (a.selectedOption !== null && a.selectedOption !== undefined && a.selectedOption !== '') {
                student.answeredQuestionIds.add(a.questionId);
            } else {
                student.answeredQuestionIds.delete(a.questionId);
            }
        }
        student.answered = student.answeredQuestionIds.size;
    } else {
        const nonNullCount = answers.filter(a => a.selectedOption !== null && a.selectedOption !== '').length;
        student.answered = Math.max(student.answered || 0, nonNullCount);
    }

    ioInstance?.to(`monitor:${examId}`).emit('student_progress', {
        attemptId,
        answered: student.answered,
    });
};

/**
 * Unified admin broadcast invoked when an attempt finishes evaluation via either
 * Socket.IO, HTTP fallback, force_submit, or exam:end.
 */
export const emitAttemptSubmittedToAdmins = (params: {
    attemptId: string;
    examId: string;
    reason?: string;
}) => {
    const reason = params.reason || 'normal';
    const label = getReasonLabel(reason) || 'Normal';
    const exam = liveExams.get(params.examId);

    if (exam) {
        const student = exam.students.get(params.attemptId);
        if (student) {
            student.status = 'SUBMITTED';
            student.reasonLabel = reason !== 'normal' ? label : undefined;
        }
    }

    ioInstance?.to('admin_room').emit('student_submitted', {
        attemptId: params.attemptId,
        examId: params.examId,
        examCode: exam?.examCode,
        reason,
        reasonLabel: label,
    });
    ioInstance?.to(`monitor:${params.examId}`).emit('student_update', {
        attemptId: params.attemptId,
        status: 'SUBMITTED',
        reason,
        reasonLabel: reason !== 'normal' ? label : undefined,
    });
};

export interface TimerExtensionBroadcastItem {
    attemptId: string;
    addedSeconds: number;
    newRemainingSeconds: number;
    totalExtraSeconds: number;
}

/**
 * Broadcasts authoritative timer extension updates to targeted students and monitoring admins.
 */
export const emitTimerExtendedToAttempts = (
    examId: string,
    updates: TimerExtensionBroadcastItem[]
) => {
    if (!ioInstance || updates.length === 0) return;

    for (const item of updates) {
        ioInstance.to(`attempt:${item.attemptId}`).emit('timer_extended', {
            attemptId: item.attemptId,
            examId,
            addedSeconds: item.addedSeconds,
            newRemainingSeconds: item.newRemainingSeconds,
            totalExtraSeconds: item.totalExtraSeconds,
        });
    }

    ioInstance.to(`monitor:${examId}`).emit('exam_timers_updated', {
        examId,
        updates,
    });
};

/**
 * Updates live memory map and broadcasts student status change when admin resumes a student.
 */
export const emitStudentResumedToMonitor = (
    examId: string,
    attemptId: string,
    status: string = 'WAITING'
) => {
    const exam = liveExams.get(examId);
    if (exam) {
        const student = exam.students.get(attemptId);
        if (student) {
            student.status = status;
            student.reasonLabel = undefined;
        }
    }
    ioInstance?.to(`monitor:${examId}`).emit('student_update', {
        attemptId,
        status,
        reasonLabel: undefined,
    });
};

/**
 * Computes and returns exact remaining seconds at the moment an active attempt is paused/ended/disconnected.
 */
async function computeSuspendedRemainingSeconds(attemptId: string): Promise<number | null> {
    try {
        let { data: att, error } = await supabase
            .from('student_attempts')
            .select('exam_id, status, start_time, extra_seconds, preserved_remaining_seconds')
            .eq('id', attemptId)
            .maybeSingle();

        if (error && error.code === '42703') {
            const retry = await supabase
                .from('student_attempts')
                .select('exam_id, status, start_time')
                .eq('id', attemptId)
                .maybeSingle();
            att = retry.data as any;
        }
        if (!att) return null;

        if (att.status === 'WAITING' && typeof (att as any).preserved_remaining_seconds === 'number') {
            return Math.max(0, Number((att as any).preserved_remaining_seconds));
        }

        if (!att.start_time || !att.exam_id) return null;

        const { data: examRow } = await supabase
            .from('exams')
            .select('duration_minutes')
            .eq('id', att.exam_id)
            .maybeSingle();

        const baseSec = ((examRow?.duration_minutes) || 30) * 60;
        const extraSec = Number((att as any).extra_seconds || 0);
        const startMs = new Date(att.start_time).getTime();
        const usedSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        return Math.max(0, (baseSec + extraSec) - usedSec);
    } catch {
        return null;
    }
}

const requireAdminSocket = (socket: Socket, eventName: string): boolean => {
    if (socket.data?.isAdmin) return true;
    console.warn(`[SOCKET_AUTH] Blocked unauthorized admin event "${eventName}" from socket ${socket.id}`);
    socket.emit('admin_auth_error', { error: 'Unauthorized: Admin authentication required.' });
    return false;
};

export const setupSocketHandlers = (io: Server) => {
    ioInstance = io;

    // Authenticate admin sockets via handshake JWT without blocking student/QR clients
    io.use((socket, next) => {
        try {
            const authToken = socket.handshake.auth?.token;
            const headerAuth = socket.handshake.headers?.authorization;
            const bearerToken =
                typeof authToken === 'string' && authToken.trim()
                    ? authToken.trim()
                    : typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')
                        ? headerAuth.slice(7).trim()
                        : '';

            if (bearerToken) {
                const decoded = jwt.verify(bearerToken, getJwtSecret()) as unknown as {
                    id: string;
                    email: string;
                    role: string;
                };
                socket.data.isAdmin = true;
                socket.data.adminUser = decoded;
            } else {
                socket.data.isAdmin = false;
            }
        } catch {
            socket.data.isAdmin = false;
        }
        next();
    });

    io.on('connection', (socket: Socket) => {
        console.log(`Client connected: ${socket.id} (admin=${Boolean(socket.data?.isAdmin)})`);

        // ─── ADMIN ───────────────────────────────────────────────────────────
        socket.on('admin_join', () => {
            if (!requireAdminSocket(socket, 'admin_join')) return;
            socket.join('admin_room');
            const snapshot = Array.from(liveExams.values()).map(e => ({
                examId: e.examId,
                examCode: e.examCode,
                startedAt: e.startedAt,
                studentCount: e.students.size,
                students: Array.from(e.students.values()).map(({ answeredQuestionIds: _ids, ...rest }) => rest),
            }));
            socket.emit('live_snapshot', snapshot);
        });

        // Admin joins a specific exam room for live monitoring
        socket.on('admin_monitor_exam', async (payload: { examId: string }) => {
            if (!requireAdminSocket(socket, 'admin_monitor_exam')) return;
            if (!payload?.examId) return;
            socket.join(`monitor:${payload.examId}`);
            let exam = liveExams.get(payload.examId);

            // If backend restarted or exam not in memory, hydrate from DB
            if (!exam) {
                const { data: dbExam } = await supabase.from('exams').select('exam_code, start_time, status').eq('id', payload.examId).maybeSingle();
                if (dbExam) {
                    exam = {
                        examId: payload.examId,
                        examCode: dbExam.exam_code,
                        startedAt: dbExam.start_time || new Date().toISOString(),
                        students: new Map(),
                    };
                    liveExams.set(payload.examId, exam);
                }
            }

            // Always sync latest attempts and answers from DB when monitor connects
            let { data: attempts, error: attError } = await supabase.from('student_attempts')
                .select('id, student_name, roll_number, socket_id, join_time, created_at, status, submit_reason, verification_status')
                .eq('exam_id', payload.examId);
            if (attError && attError.code === '42703') {
                const retry = await supabase.from('student_attempts')
                    .select('id, student_name, roll_number, socket_id, join_time, created_at, status, submit_reason')
                    .eq('exam_id', payload.examId);
                attempts = retry.data as any;
                attError = retry.error;
            }

            if (attError) {
                console.error('Error fetching student attempts for live monitor:', attError);
            }

            if (attempts && exam) {
                const attemptIds = attempts.map(a => a.id);
                const answerSets = new Map<string, Set<string>>();
                if (attemptIds.length > 0) {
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
                    exam.answersHydratedAt = Date.now();
                }

                for (const a of attempts) {
                    const memStudent = exam.students.get(a.id);
                    const dbSet = answerSets.get(a.id);
                    const mergedStatus = TERMINAL_ATTEMPT_STATUSES.has(a.status)
                        ? a.status
                        : (memStudent?.status && TERMINAL_ATTEMPT_STATUSES.has(memStudent.status) ? memStudent.status : a.status);

                    exam.students.set(a.id, {
                        attemptId: a.id,
                        name: a.student_name,
                        rollNumber: a.roll_number,
                        socketId: memStudent?.socketId || a.socket_id,
                        joinedAt: a.join_time || a.created_at,
                        status: mergedStatus,
                        verificationStatus: memStudent?.verificationStatus || (a as any).verification_status || 'NOT_REQUIRED',
                        answered: Math.max(dbSet?.size || 0, memStudent?.answered || 0),
                        answeredQuestionIds: memStudent?.answeredQuestionIds || dbSet,
                        reasonLabel: getReasonLabel(a.submit_reason),
                    });
                }
            }

            if (exam) {
                socket.emit('exam_live_snapshot', {
                    examCode: exam.examCode,
                    examId: exam.examId,
                    startedAt: exam.startedAt,
                    students: Array.from(exam.students.values()).map(({ answeredQuestionIds: _ids, ...rest }) => rest),
                });
            }
        });

        // Admin starts an exam
        socket.on('exam:start', async (payload: { examId: string; examCode?: string }) => {
            if (!requireAdminSocket(socket, 'exam:start')) return;
            const examId = payload?.examId;
            if (!examId) return;

            let examCode = payload.examCode;
            if (!examCode) {
                const { data } = await supabase.from('exams').select('exam_code').eq('id', examId).maybeSingle();
                examCode = data?.exam_code || 'UNKNOWN';
            }

            const startTimeISO = new Date().toISOString();
            await supabase.from('exams')
                .update({ status: 'ACTIVE', start_time: startTimeISO })
                .eq('id', examId);

            liveExams.set(examId, {
                examId,
                examCode: examCode as string,
                startedAt: startTimeISO,
                answersHydratedAt: Date.now(),
                students: new Map(),
            });

            io.to(`exam:${examId}`).emit('exam:started', { examId, startedAt: startTimeISO });
            io.to('admin_room').emit('admin:exam_started', {
                examId,
                examCode,
                startedAt: startTimeISO,
            });

            console.log(`Exam ${examCode} (ID: ${examId}) started by admin at ${startTimeISO}`);
        });

        // Admin ends exam for all — DB is authoritative source of truth with bounded concurrency
        socket.on('exam:end', async (payload: { examId: string }) => {
            if (!requireAdminSocket(socket, 'exam:end')) return;
            const examId = payload?.examId;
            if (!examId) return;

            const existingLive = liveExams.get(examId);
            let examCode = existingLive?.examCode;
            if (!examCode) {
                const { data: ex } = await supabase.from('exams').select('exam_code').eq('id', examId).maybeSingle();
                examCode = ex?.exam_code;
            }

            // 1. Mark exam ENDED in DB first so no new joins/QR starts can occur
            await supabase.from('exams').update({ status: 'ENDED' }).eq('id', examId);

            // 2. Notify connected students to push final local answers immediately & terminate QR waiting screens
            io.to(`exam:${examId}`).emit('force_submit');
            emitQrExamEnded(examId);

            // 3. Query DB for all unfinished attempts (resilient across server restarts & disconnects)
            const { data: unfinishedAttempts, error: fetchErr } = await supabase
                .from('student_attempts')
                .select('id, status, socket_id, start_time')
                .eq('exam_id', examId)
                .in('status', ['WAITING', 'IN_PROGRESS', 'DISCONNECTED']);

            if (fetchErr) {
                console.error(`[EXAM_END] Error querying attempts for exam ${examId}:`, fetchErr);
            }

            const unstartedQrWaiters = (unfinishedAttempts || []).filter(
                a => a.status === 'WAITING' && !a.start_time
            );
            const offlineOrDisconnected = (unfinishedAttempts || []).filter(a => {
                if (a.status === 'WAITING' && !a.start_time) return false;
                const isSocketOnline = Boolean(a.socket_id && io.sockets.sockets.has(a.socket_id));
                return a.status === 'DISCONNECTED' || !isSocketOnline;
            });

            // Mark unstarted QR-waiting students ended without creating empty exam scores
            if (unstartedQrWaiters.length > 0) {
                await supabase
                    .from('student_attempts')
                    .update({ status: 'ENDED_BY_ADMIN', submit_reason: 'exam_ended' })
                    .in('id', unstartedQrWaiters.map(a => a.id))
                    .eq('status', 'WAITING');
            }

            // 4. Immediately evaluate offline/disconnected attempts with bounded concurrency (5)
            await runWithConcurrency(offlineOrDisconnected, 5, async (att) => {
                await finalizeAndSubmitAttempt({
                    attemptId: att.id,
                    examId,
                    reason: 'timeout',
                });
            });

            // 5. Follow-up DB sweep after 3s grace period so online clients can flush final answers first,
            // guaranteeing 100% of remaining attempts are evaluated cleanly even if a client failed to submit.
            const sweepTimer = setTimeout(async () => {
                try {
                    const { data: remaining } = await supabase
                        .from('student_attempts')
                        .select('id, status, start_time')
                        .eq('exam_id', examId)
                        .in('status', ['IN_PROGRESS', 'DISCONNECTED', 'WAITING']);

                    const toFinalize = (remaining || []).filter(
                        a => !(a.status === 'WAITING' && !a.start_time)
                    );

                    await runWithConcurrency(toFinalize, 5, async (att) => {
                        await finalizeAndSubmitAttempt({
                            attemptId: att.id,
                            examId,
                            reason: 'timeout',
                        });
                    });
                } catch (err) {
                    console.error(`[EXAM_END_SWEEP] Final sweep error for exam ${examId}:`, err);
                } finally {
                    liveExams.delete(examId);
                }
            }, 3000);
            sweepTimer.unref();

            // Notify admins
            io.to('admin_room').emit('admin:exam_ended', { examId, examCode });
        });

        // Admin force-submits a specific student
        socket.on('force_submit', async (payload: { attemptId: string; socketId: string; examId: string }) => {
            if (!requireAdminSocket(socket, 'force_submit')) return;
            if (!payload?.attemptId) return;

            await finalizeAndSubmitAttempt({
                attemptId: payload.attemptId,
                examId: payload.examId,
                reason: 'normal',
            });
            if (payload.socketId) {
                io.to(payload.socketId).emit('force_submit');
            }
        });

        socket.on('end_student', async (payload: { attemptId: string; socketId: string; examId: string }) => {
            if (!requireAdminSocket(socket, 'end_student')) return;
            if (!payload?.attemptId) return;
            const nowISO = new Date().toISOString();
            const remainingSec = await computeSuspendedRemainingSeconds(payload.attemptId);
            const endPayload: Record<string, any> = {
                status: 'ENDED_BY_ADMIN',
                last_active_at: nowISO,
            };
            if (remainingSec !== null) {
                endPayload.preserved_remaining_seconds = remainingSec;
            }
            const { error: endErr } = await supabase
                .from('student_attempts')
                .update(endPayload)
                .eq('id', payload.attemptId);
            if (endErr && endErr.code === '42703') {
                await supabase
                    .from('student_attempts')
                    .update({ status: 'ENDED_BY_ADMIN' })
                    .eq('id', payload.attemptId);
            }
            if (payload.socketId) {
                io.to(payload.socketId).emit('end_student');
            }
            io.to(`attempt:${payload.attemptId}`).emit('end_student');
            const exam = liveExams.get(payload.examId);
            if (exam) {
                const st = exam.students.get(payload.attemptId);
                if (st) st.status = 'ENDED_BY_ADMIN';
            }
            io.to(`monitor:${payload.examId}`).emit('student_update', { attemptId: payload.attemptId, status: 'ENDED_BY_ADMIN' });
        });

        socket.on('restart_student', async (payload: { attemptId: string; socketId: string; examId: string }) => {
            if (!requireAdminSocket(socket, 'restart_student')) return;
            if (!payload?.attemptId) return;
            const { error: restartErr } = await supabase
                .from('student_attempts')
                .update({
                    status: 'WAITING',
                    start_time: null,
                    assigned_question_ids: null,
                    assigned_option_orders: null,
                })
                .eq('id', payload.attemptId);
            if (restartErr && restartErr.code === '42703') {
                await supabase
                    .from('student_attempts')
                    .update({ status: 'WAITING', start_time: null, assigned_question_ids: null })
                    .eq('id', payload.attemptId);
            }
            await supabase.from('student_answers').delete().eq('attempt_id', payload.attemptId);
            await supabase.from('results').delete().eq('attempt_id', payload.attemptId);
            if (payload.socketId) {
                io.to(payload.socketId).emit('restart_student');
            }
            const exam = liveExams.get(payload.examId);
            if (exam) {
                const student = exam.students.get(payload.attemptId);
                if (student) {
                    student.status = 'WAITING';
                    student.answered = 0;
                    student.answeredQuestionIds?.clear();
                }
            }
            io.to(`monitor:${payload.examId}`).emit('student_update', { attemptId: payload.attemptId, status: 'WAITING' });
        });

        socket.on('announcement', (payload: { examId: string; message: string }) => {
            if (!requireAdminSocket(socket, 'announcement')) return;
            if (!payload?.examId || !payload?.message) return;
            io.to(`exam:${payload.examId}`).emit('announcement', payload.message);
        });

        // ─── STUDENT QR VERIFICATION SUBSCRIPTION ──────────────────────────
        socket.on('qr:subscribe', async (payload: { attemptId: string; examId: string; verificationId: string; subscribeSig: string }) => {
            try {
                if (!payload?.attemptId || !payload?.verificationId || !verifySubscribeSignature(payload.attemptId, payload.verificationId, payload.subscribeSig)) {
                    socket.emit('qr:auth_error', { error: 'Unauthorized QR subscription.' });
                    return;
                }

                socket.join(`qr_attempt:${payload.attemptId}`);
                if (payload.examId) {
                    socket.join(`qr_exam:${payload.examId}`);
                }

                const [{ data: qrRow }, { data: examRow }] = await Promise.all([
                    supabase
                        .from('qr_verifications')
                        .select('id, status, expires_at, scanned_at, decided_at')
                        .eq('id', payload.verificationId)
                        .eq('attempt_id', payload.attemptId)
                        .maybeSingle(),
                    payload.examId
                        ? supabase.from('exams').select('status').eq('id', payload.examId).maybeSingle()
                        : Promise.resolve({ data: null }),
                ]);

                if (examRow?.status === 'ENDED') {
                    socket.emit('qr:exam_ended', { examId: payload.examId });
                    return;
                }

                if (qrRow) {
                    let status = qrRow.status;
                    if ((status === 'PENDING' || status === 'SCANNED') && new Date(qrRow.expires_at).getTime() <= Date.now()) {
                        status = 'EXPIRED';
                        await supabase
                            .from('qr_verifications')
                            .update({ status: 'EXPIRED', updated_at: new Date().toISOString() })
                            .eq('id', qrRow.id)
                            .in('status', ['PENDING', 'SCANNED']);
                    }
                    socket.emit('qr:status', {
                        attemptId: payload.attemptId,
                        verificationId: qrRow.id,
                        status,
                        scannedAt: qrRow.scanned_at,
                        decidedAt: qrRow.decided_at,
                    });
                }
            } catch (err) {
                console.error('[SOCKET_QR_SUBSCRIBE] Error:', err);
            }
        });

        // ─── STUDENT ─────────────────────────────────────────────────────────
        socket.on('join_exam', async (payload: { examId: string; attemptId: string; name: string; rollNumber: string; appVersion?: string }) => {
            const versionCheck = validateAppVersion(payload?.appVersion);
            if (!versionCheck.valid) {
                socket.emit('version_error', {
                    error: 'Application Update Required',
                    details: `Your application version is outdated or not supported for this examination. Required version: ${versionCheck.requiredVersion}. Installed version: ${versionCheck.clientVersion}.`,
                });
                socket.disconnect(true);
                return;
            }

            if (!payload?.examId || !payload?.attemptId) {
                socket.emit('end_student');
                socket.disconnect(true);
                return;
            }

            // Combined metadata verification: exam existence + QR gate + attempt terminal state + isolation check
            let { data: examMeta, error: examMetaErr } = await supabase
                .from('exams')
                .select('id, exam_code, start_time, status, qr_verification_enabled')
                .eq('id', payload.examId)
                .maybeSingle();
            if (examMetaErr && examMetaErr.code === '42703') {
                const retry = await supabase
                    .from('exams')
                    .select('id, exam_code, start_time, status')
                    .eq('id', payload.examId)
                    .maybeSingle();
                examMeta = retry.data as any;
            }

            let { data: attemptRow, error: attRowErr } = await supabase
                .from('student_attempts')
                .select('id, exam_id, status, verification_status, student_name, roll_number, join_time, created_at')
                .eq('id', payload.attemptId)
                .maybeSingle();
            if (attRowErr && attRowErr.code === '42703') {
                const retry = await supabase
                    .from('student_attempts')
                    .select('id, exam_id, status, student_name, roll_number, join_time, created_at')
                    .eq('id', payload.attemptId)
                    .maybeSingle();
                attemptRow = retry.data as any;
            }

            if (!examMeta || !attemptRow || attemptRow.exam_id !== payload.examId) {
                socket.emit('end_student');
                socket.disconnect(true);
                return;
            }

            // Isolate QR check strictly to when qr_verification_enabled === true
            if (Boolean((examMeta as any).qr_verification_enabled) && (attemptRow as any).verification_status !== 'APPROVED') {
                socket.emit('end_student');
                socket.disconnect(true);
                return;
            }

            // Terminal attempts must NEVER be reactivated back to IN_PROGRESS
            if (attemptRow.status === 'ENDED_BY_ADMIN') {
                socket.emit('end_student');
                socket.disconnect(true);
                return;
            }

            if (TERMINAL_ATTEMPT_STATUSES.has(attemptRow.status)) {
                const outcome = await finalizeAndSubmitAttempt({
                    attemptId: attemptRow.id,
                    examId: payload.examId,
                    reason: 'normal',
                });
                socket.emit('exam_submitted', {
                    success: true,
                    alreadySubmitted: true,
                    ...(outcome.showResultsToStudents
                        ? {
                            result: {
                                score: outcome.score,
                                correct: outcome.correct,
                                incorrect: outcome.incorrect,
                                skipped: outcome.skipped,
                                totalMarks: outcome.totalMarks,
                                percentage: outcome.percentage,
                            },
                        }
                        : {}),
                });
                return;
            }

            // Bind attempt & exam identity to this socket for subsequent events
            socket.data.attemptId = payload.attemptId;
            socket.data.examId = payload.examId;
            socket.join(`exam:${payload.examId}`);
            socket.join(`attempt:${payload.attemptId}`);

            const nowISO = new Date().toISOString();
            const { error: joinUpdErr } = await supabase.from('student_attempts')
                .update({ socket_id: socket.id, status: 'IN_PROGRESS', last_active_at: nowISO })
                .eq('id', payload.attemptId)
                .in('status', ['WAITING', 'IN_PROGRESS', 'DISCONNECTED']);
            if (joinUpdErr && joinUpdErr.code === '42703') {
                await supabase.from('student_attempts')
                    .update({ socket_id: socket.id, status: 'IN_PROGRESS' })
                    .eq('id', payload.attemptId)
                    .in('status', ['WAITING', 'IN_PROGRESS', 'DISCONNECTED']);
            }

            // Get accurate answered set from DB in case of reconnect
            const { data: ansData } = await supabase
                .from('student_answers')
                .select('question_id')
                .eq('attempt_id', payload.attemptId)
                .not('selected_option', 'is', null);

            const answeredQuestionIds = new Set<string>(
                (ansData || []).map(a => a.question_id).filter(Boolean)
            );
            const answeredCount = answeredQuestionIds.size;

            const studentInfo: LiveStudentEntry = {
                attemptId: payload.attemptId,
                name: attemptRow.student_name || payload.name,
                rollNumber: attemptRow.roll_number || payload.rollNumber,
                socketId: socket.id,
                joinedAt: attemptRow.join_time || attemptRow.created_at || new Date().toISOString(),
                status: 'IN_PROGRESS',
                answered: answeredCount,
                answeredQuestionIds,
            };

            let exam = liveExams.get(payload.examId);
            if (!exam) {
                exam = {
                    examId: payload.examId,
                    examCode: examMeta.exam_code || 'UNKNOWN',
                    startedAt: examMeta.start_time || new Date().toISOString(),
                    students: new Map(),
                };
                liveExams.set(payload.examId, exam);
            }
            exam.students.set(payload.attemptId, studentInfo);

            const { answeredQuestionIds: _ids, ...publicStudentInfo } = studentInfo;
            io.to('admin_room').emit('student_connected', {
                ...publicStudentInfo,
                examId: payload.examId,
                examCode: exam.examCode,
            });
            io.to(`monitor:${payload.examId}`).emit('student_joined', publicStudentInfo);
        });

        socket.on('sync_batch', async (payload: { attemptId: string; examId: string; answers: { questionId: string; selectedOption: string | null }[] }, callback?: (err: any, res?: any) => void) => {
            try {
                if (callback) {
                    callback(null, { success: true });
                }

                if (!payload?.attemptId || !payload?.examId) return;
                if (socket.data.attemptId && socket.data.attemptId !== payload.attemptId) {
                    return; // Isolate socket to its own bound attempt
                }

                if (Array.isArray(payload.answers)) {
                    let exam = liveExams.get(payload.examId);
                    if (!exam) {
                        const { data: dbExam } = await supabase.from('exams').select('exam_code, start_time').eq('id', payload.examId).maybeSingle();
                        exam = {
                            examId: payload.examId,
                            examCode: dbExam?.exam_code || 'UNKNOWN',
                            startedAt: dbExam?.start_time || new Date().toISOString(),
                            students: new Map(),
                        };
                        liveExams.set(payload.examId, exam);
                    }

                    let student = exam.students.get(payload.attemptId);
                    if (!student) {
                        const { data: att } = await supabase
                            .from('student_attempts')
                            .select('student_name, roll_number, socket_id, join_time, created_at, status')
                            .eq('id', payload.attemptId)
                            .maybeSingle();
                        if (att) {
                            student = {
                                attemptId: payload.attemptId,
                                name: att.student_name,
                                rollNumber: att.roll_number,
                                socketId: att.socket_id || socket.id,
                                joinedAt: att.join_time || att.created_at,
                                status: att.status,
                                answered: 0,
                                answeredQuestionIds: new Set<string>(),
                            };
                            exam.students.set(payload.attemptId, student);
                        }
                    }

                    if (student) {
                        if (student.answeredQuestionIds) {
                            for (const a of payload.answers) {
                                if (a.selectedOption !== null && a.selectedOption !== undefined && a.selectedOption !== '') {
                                    student.answeredQuestionIds.add(a.questionId);
                                } else {
                                    student.answeredQuestionIds.delete(a.questionId);
                                }
                            }
                            student.answered = student.answeredQuestionIds.size;
                        } else {
                            const nonNullCount = payload.answers.filter(a => a.selectedOption !== null).length;
                            student.answered = Math.max(student.answered || 0, nonNullCount);
                        }
                    }

                    io.to(`monitor:${payload.examId}`).emit('student_progress', {
                        attemptId: payload.attemptId,
                        answered: exam.students.get(payload.attemptId)?.answered ?? 0,
                    });
                }
            } catch (err) {
                console.error('sync_batch error:', err);
                if (callback) callback(null, { success: true });
            }
        });

        socket.on('submit_exam', async (payload: { attemptId: string; examId: string; reason?: string }) => {
            if (!payload?.attemptId) return;
            if (socket.data.attemptId && socket.data.attemptId !== payload.attemptId) {
                socket.emit('exam_submission_failed', { error: 'Attempt mismatch' });
                return;
            }

            const reason = payload.reason || 'normal';
            const outcome = await finalizeAndSubmitAttempt({
                attemptId: payload.attemptId,
                examId: payload.examId,
                reason,
            });

            if (!outcome.success) {
                socket.emit('exam_submission_failed', {
                    error: typeof outcome.error === 'string' ? outcome.error : 'Submission failed',
                });
                return;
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

            socket.emit('exam_submitted', {
                success: true,
                alreadySubmitted: Boolean(outcome.alreadyEvaluated),
                ...(clientResult ? { result: clientResult } : {}),
            });
        });

        const handleStudentSecurityEvent = async (
            payload: IncomingSecurityEventPayload & { type?: string; timestamp?: string },
            callback?: (ack: { ok: boolean; eventId?: string; error?: string }) => void
        ) => {
            try {
                const attemptId = String(socket.data.attemptId || payload?.attemptId || '').trim();
                if (!attemptId) {
                    callback?.({ ok: false, error: 'Attempt not bound' });
                    return;
                }
                if (socket.data.attemptId && payload?.attemptId && socket.data.attemptId !== payload.attemptId) {
                    callback?.({ ok: false, error: 'Attempt mismatch' });
                    return;
                }

                const normalizedPayload: IncomingSecurityEventPayload = {
                    eventId: payload?.eventId,
                    attemptId,
                    examId: socket.data.examId || payload?.examId,
                    eventType: payload?.eventType || payload?.type,
                    severity: payload?.severity,
                    description: payload?.description,
                    detectedAt: payload?.detectedAt || payload?.timestamp,
                    metadata: payload?.metadata,
                };

                const outcome = await recordSecurityEvent({
                    attemptId,
                    boundExamId: socket.data.examId,
                    payload: normalizedPayload,
                });

                callback?.({
                    ok: outcome.ok,
                    eventId: outcome.eventId,
                    ...(outcome.error ? { error: outcome.error } : {}),
                });
            } catch (err) {
                console.error('[SOCKET_SECURITY_EVENT] Error:', err);
                callback?.({ ok: false, error: 'Internal server error' });
            }
        };

        socket.on('security_event', handleStudentSecurityEvent);
        socket.on('violation_logged', handleStudentSecurityEvent);

        socket.on('heartbeat', () => {
            socket.emit('heartbeat_ack', new Date().toISOString());
        });

        socket.on('disconnect', async () => {
            console.log(`Client disconnected: ${socket.id}`);
            const { data } = await supabase
                .from('student_attempts')
                .select('id, exam_id, status')
                .eq('socket_id', socket.id)
                .maybeSingle();

            if (data && !TERMINAL_ATTEMPT_STATUSES.has(data.status)) {
                const nowISO = new Date().toISOString();
                const remainingSec = data.status === 'IN_PROGRESS'
                    ? await computeSuspendedRemainingSeconds(data.id)
                    : null;
                const discPayload: Record<string, any> = {
                    status: 'DISCONNECTED',
                    last_active_at: nowISO,
                };
                if (remainingSec !== null) {
                    discPayload.preserved_remaining_seconds = remainingSec;
                }
                const { error: discErr } = await supabase
                    .from('student_attempts')
                    .update(discPayload)
                    .eq('id', data.id)
                    .in('status', ['WAITING', 'IN_PROGRESS']);
                if (discErr && discErr.code === '42703') {
                    await supabase
                        .from('student_attempts')
                        .update({ status: 'DISCONNECTED' })
                        .eq('id', data.id)
                        .in('status', ['WAITING', 'IN_PROGRESS']);
                }

                io.to('admin_room').emit('student_disconnected', { attemptId: data.id, socketId: socket.id });

                const exam = liveExams.get(data.exam_id);
                if (exam && exam.students.has(data.id)) {
                    const student = exam.students.get(data.id);
                    if (student && !TERMINAL_ATTEMPT_STATUSES.has(student.status)) {
                        student.status = 'DISCONNECTED';
                        io.to(`monitor:${exam.examId}`).emit('student_update', { attemptId: data.id, status: 'DISCONNECTED' });
                    }
                }
            }
        });
    });
};

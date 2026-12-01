import { Server, Socket } from 'socket.io';
import { supabase } from '../config/supabase';
import { evaluateExam } from '../controllers/evaluationController';
import { flushAttemptToSupabase } from '../redisSyncWorker';
import { validateAppVersion } from '../config/version';
import { verifySubscribeSignature } from '../utils/qrVerification';

// Track active exams and connected students in memory for speed
// Keyed by examId
export const liveExams: Map<string, { examId: string; examCode: string; startedAt: string; students: Map<string, any> }> = new Map();

let ioInstance: Server | null = null;

export const emitQrStatusToAttempt = (
    attemptId: string,
    payload: {
        attemptId: string;
        verificationId: string;
        status: string;
        scannedAt?: string | null;
        decidedAt?: string | null;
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

export const setupSocketHandlers = (io: Server) => {
    ioInstance = io;
    io.on('connection', (socket: Socket) => {
        console.log(`Client connected: ${socket.id}`);

        // ─── ADMIN ───────────────────────────────────────────────────────────
        socket.on('admin_join', () => {
            socket.join('admin_room');
            // Send current live snapshot
            const snapshot = Array.from(liveExams.values()).map(e => ({
                examId: e.examId,
                examCode: e.examCode,
                startedAt: e.startedAt,
                studentCount: e.students.size,
                students: Array.from(e.students.values()),
            }));
            socket.emit('live_snapshot', snapshot);
        });

        // Admin joins a specific exam room for live monitoring
        socket.on('admin_monitor_exam', async (payload: { examId: string }) => {
            if (!payload?.examId) return;
            socket.join(`monitor:${payload.examId}`);
            let exam = liveExams.get(payload.examId);
            
            // If backend restarted or exam not in memory, hydrate from DB
            if (!exam) {
                const { data: dbExam } = await supabase.from('exams').select('exam_code, start_time, status').eq('id', payload.examId).single();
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

            // Always sync latest attempts and answers from DB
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
                const answerCounts: Record<string, number> = {};
                if (attemptIds.length > 0) {
                    const { data: ansData } = await supabase
                        .from('student_answers')
                        .select('attempt_id')
                        .in('attempt_id', attemptIds)
                        .not('selected_option', 'is', null);

                    if (ansData) {
                        for (const ans of ansData) {
                            answerCounts[ans.attempt_id] = (answerCounts[ans.attempt_id] || 0) + 1;
                        }
                    }
                }

                for (const a of attempts) {
                    const memStudent = exam.students.get(a.id);
                    const label = a.submit_reason === 'network_lost' ? 'Network Lost' :
                              a.submit_reason === 'app_closed' ? 'App Closed' :
                              a.submit_reason === 'timeout' ? 'Time Expired' : 
                              (a.submit_reason && a.submit_reason !== 'normal' ? a.submit_reason : undefined);
                              
                    exam.students.set(a.id, {
                        attemptId: a.id,
                        name: a.student_name,
                        rollNumber: a.roll_number,
                        socketId: memStudent?.socketId || a.socket_id,
                        joinedAt: a.join_time || a.created_at,
                        status: memStudent?.status || a.status,
                        verificationStatus: memStudent?.verificationStatus || (a as any).verification_status || 'NOT_REQUIRED',
                        answered: Math.max(answerCounts[a.id] || 0, memStudent?.answered || 0),
                        reasonLabel: label
                    });
                }
            }

            if (exam) {
                socket.emit('exam_live_snapshot', {
                    examCode: exam.examCode,
                    examId: exam.examId,
                    startedAt: exam.startedAt,
                    students: Array.from(exam.students.values()),
                });
            }
        });

        // Admin starts an exam
        socket.on('exam:start', async (payload: { examId: string; examCode?: string }) => {
            const { examId } = payload;
            
            // Look up examCode from db if not passed
            let examCode = payload.examCode;
            if (!examCode) {
                const { data } = await supabase.from('exams').select('exam_code').eq('id', examId).single();
                examCode = data?.exam_code || 'UNKNOWN';
            }
            
            const startTimeISO = new Date().toISOString();
            // Update DB
            await supabase.from('exams')
                .update({ status: 'ACTIVE', start_time: startTimeISO })
                .eq('id', examId);

            // Register in live map
            liveExams.set(examId, {
                examId,
                examCode: examCode as string,
                startedAt: startTimeISO,
                students: new Map(),
            });

            // Broadcast to all students waiting in exam room
            io.to(`exam:${examId}`).emit('exam:started', { examId, startedAt: startTimeISO });

            // Notify all admins
            io.to('admin_room').emit('admin:exam_started', {
                examId,
                examCode,
                startedAt: startTimeISO,
            });

            console.log(`Exam ${examCode} (ID: ${examId}) started by admin at ${startTimeISO}`);
        });

        // Admin ends exam for all
        socket.on('exam:end', async (payload: { examId: string }) => {
            const { examId } = payload;

            // Force submit all pending attempts - flush Redis first to ensure all answers are saved
            const exam = liveExams.get(examId);
            if (exam) {
                for (const [, student] of exam.students) {
                    if (student.status === 'IN_PROGRESS' && student.attemptId) {
                        await flushAttemptToSupabase(student.attemptId);
                        await evaluateExam(student.attemptId);
                    }
                }
            }

            // Update DB
            await supabase.from('exams').update({ status: 'ENDED' }).eq('id', examId);

            // Notify all students in room to auto-submit & notify any QR-waiting students
            io.to(`exam:${examId}`).emit('force_submit');
            emitQrExamEnded(examId);

            // Clean up live map
            liveExams.delete(examId);

            // Notify admins
            io.to('admin_room').emit('admin:exam_ended', { examId, examCode: exam?.examCode });
        });

        // Admin force-submits a specific student
        socket.on('force_submit', async (payload: { attemptId: string; socketId: string; examId: string }) => {
            await flushAttemptToSupabase(payload.attemptId);
            await evaluateExam(payload.attemptId);
            if (payload.socketId) {
                io.to(payload.socketId).emit('force_submit');
            }
            // Update student status in live map
            const exam = liveExams.get(payload.examId);
            if (exam) {
                const student = exam.students.get(payload.attemptId);
                if (student) student.status = 'SUBMITTED';
            }
            io.to(`monitor:${payload.examId}`).emit('student_update', { attemptId: payload.attemptId, status: 'SUBMITTED' });
        });

        socket.on('end_student', async (payload: { attemptId: string; socketId: string; examId: string }) => {
            await supabase.from('student_attempts').update({ status: 'ENDED_BY_ADMIN' }).eq('id', payload.attemptId);
            if (payload.socketId) {
                io.to(payload.socketId).emit('end_student');
            }
            const exam = liveExams.get(payload.examId);
            if (exam) exam.students.delete(payload.attemptId);
            io.to(`monitor:${payload.examId}`).emit('student_update', { attemptId: payload.attemptId, status: 'ENDED_BY_ADMIN' });
        });

        socket.on('restart_student', async (payload: { attemptId: string; socketId: string; examId: string }) => {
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
            if (payload.socketId) {
                io.to(payload.socketId).emit('restart_student');
            }
            const exam = liveExams.get(payload.examId);
            if (exam) {
                const student = exam.students.get(payload.attemptId);
                if (student) student.status = 'WAITING';
            }
            io.to(`monitor:${payload.examId}`).emit('student_update', { attemptId: payload.attemptId, status: 'WAITING' });
        });

        socket.on('announcement', (payload: { examId: string; message: string }) => {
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
                    details: `Your application version is outdated or not supported for this examination. Required version: ${versionCheck.requiredVersion}. Installed version: ${versionCheck.clientVersion}.`
                });
                socket.disconnect(true);
                return;
            }

            // Defense-in-depth: block unapproved socket joins if QR verification is enabled
            const { data: examCheck } = await supabase
                .from('exams')
                .select('qr_verification_enabled')
                .eq('id', payload.examId)
                .maybeSingle();
            if (examCheck?.qr_verification_enabled) {
                const { data: attCheck } = await supabase
                    .from('student_attempts')
                    .select('verification_status')
                    .eq('id', payload.attemptId)
                    .maybeSingle();
                if (!attCheck || attCheck.verification_status !== 'APPROVED') {
                    socket.emit('end_student');
                    socket.disconnect(true);
                    return;
                }
            }

            socket.join(`exam:${payload.examId}`);
            await supabase.from('student_attempts')
                .update({ socket_id: socket.id, status: 'IN_PROGRESS' })
                .eq('id', payload.attemptId);

            // Get accurate answered count from DB in case of reconnect
            const { data: ansData } = await supabase
                .from('student_answers')
                .select('id')
                .eq('attempt_id', payload.attemptId)
                .not('selected_option', 'is', null);

            const answeredCount = ansData?.length || 0;

            const studentInfo = {
                attemptId: payload.attemptId,
                name: payload.name,
                rollNumber: payload.rollNumber,
                socketId: socket.id,
                joinedAt: new Date().toISOString(),
                status: 'IN_PROGRESS',
                answered: answeredCount,
            };

            // Update live map
            let exam = liveExams.get(payload.examId);
            if (!exam) {
                const { data: dbExam } = await supabase.from('exams').select('exam_code, start_time').eq('id', payload.examId).single();
                exam = {
                    examId: payload.examId,
                    examCode: dbExam?.exam_code || 'UNKNOWN',
                    startedAt: dbExam?.start_time || new Date().toISOString(),
                    students: new Map(),
                };
                liveExams.set(payload.examId, exam);
            }
            exam.students.set(payload.attemptId, studentInfo);

            // Notify admins
            io.to('admin_room').emit('student_connected', { ...studentInfo, examId: payload.examId, examCode: exam?.examCode });
            io.to(`monitor:${payload.examId}`).emit('student_joined', studentInfo);
        });

        socket.on('sync_batch', async (payload: { attemptId: string; examId: string; answers: { questionId: string; selectedOption: string | null }[] }, callback: (err: any, res?: any) => void) => {
            // sync_batch is now MONITORING ONLY — HTTP POST /api/attempts/:id/answers is the guaranteed save path.
            // This event only updates the live monitoring dashboard answered-count.
            try {
                if (callback) {
                    callback(null, { success: true });
                }

                if (payload.examId && payload.answers) {
                    let exam = liveExams.get(payload.examId);
                    if (!exam) {
                        const { data: dbExam } = await supabase.from('exams').select('exam_code, start_time').eq('id', payload.examId).single();
                        exam = {
                            examId: payload.examId,
                            examCode: dbExam?.exam_code || 'UNKNOWN',
                            startedAt: dbExam?.start_time || new Date().toISOString(),
                            students: new Map(),
                        };
                        liveExams.set(payload.examId, exam);
                    }
                    if (exam) {
                        let student = exam.students.get(payload.attemptId);
                        if (!student) {
                            const { data: att } = await supabase.from('student_attempts').select('student_name, roll_number, socket_id, join_time, created_at, status').eq('id', payload.attemptId).single();
                            if (att) {
                                student = {
                                    attemptId: payload.attemptId,
                                    name: att.student_name,
                                    rollNumber: att.roll_number,
                                    socketId: att.socket_id || socket.id,
                                    joinedAt: att.join_time || att.created_at,
                                    status: att.status,
                                    answered: 0
                                };
                                exam.students.set(payload.attemptId, student);
                            }
                        }
                        if (student) {
                            const nonNullCount = payload.answers.filter(a => a.selectedOption !== null).length;
                            student.answered = Math.max(student.answered || 0, nonNullCount);
                        }
                    }
                    io.to(`monitor:${payload.examId}`).emit('student_progress', {
                        attemptId: payload.attemptId,
                        answered: exam?.students.get(payload.attemptId)?.answered ?? 0,
                    });
                }
            } catch (err) {
                console.error('sync_batch error:', err);
                if (callback) callback(null, { success: true }); // never fail the client
            }
        });


        socket.on('submit_exam', async (payload: { attemptId: string; examId: string; reason?: string }) => {
            const reason = payload.reason || 'normal';
            // Flush any pending Redis answers BEFORE scoring to ensure all answers are counted
            await flushAttemptToSupabase(payload.attemptId);
            const result = await evaluateExam(payload.attemptId, reason);

            if (!result.success && reason === 'normal') {
                socket.emit('exam_submission_failed', { error: result.error || 'Submission failed' });
                return;
            }

            // Store submit reason and ensure status is explicitly SUBMITTED
            await supabase.from('student_attempts')
                .update({ 
                    status: 'SUBMITTED', 
                    submission_time: new Date().toISOString(),
                    submit_reason: reason 
                })
                .eq('id', payload.attemptId);

            socket.emit('exam_submitted', { success: true, result });

            // Update live map
            let exam = liveExams.get(payload.examId);
            if (!exam) {
                const { data: dbExam } = await supabase.from('exams').select('exam_code, start_time').eq('id', payload.examId).single();
                exam = {
                    examId: payload.examId,
                    examCode: dbExam?.exam_code || 'UNKNOWN',
                    startedAt: dbExam?.start_time || new Date().toISOString(),
                    students: new Map(),
                };
                liveExams.set(payload.examId, exam);
            }
            if (exam) {
                let student = exam.students.get(payload.attemptId);
                if (!student) {
                    const { data: att } = await supabase.from('student_attempts').select('student_name, roll_number, socket_id, join_time, created_at').eq('id', payload.attemptId).single();
                    if (att) {
                        student = {
                            attemptId: payload.attemptId,
                            name: att.student_name,
                            rollNumber: att.roll_number,
                            socketId: att.socket_id || socket.id,
                            joinedAt: att.join_time || att.created_at,
                            status: 'SUBMITTED',
                            answered: 0
                        };
                        exam.students.set(payload.attemptId, student);
                    }
                } else {
                    student.status = 'SUBMITTED';
                }
            }

            // Notify admins with reason
            const label = reason === 'network_lost' ? 'Network Lost' :
                          reason === 'app_closed' ? 'App Closed' :
                          reason === 'timeout' ? 'Time Expired' : 'Normal';
            io.to('admin_room').emit('student_submitted', { attemptId: payload.attemptId, examId: payload.examId, examCode: exam?.examCode, reason, reasonLabel: label });
            io.to(`monitor:${payload.examId}`).emit('student_update', { attemptId: payload.attemptId, status: 'SUBMITTED', reason, reasonLabel: label });
        });

        socket.on('heartbeat', () => {
            socket.emit('heartbeat_ack', new Date().toISOString());
        });

        socket.on('disconnect', async () => {
            console.log(`Client disconnected: ${socket.id}`);
            const { data } = await supabase.from('student_attempts').select('id, exam_id, status').eq('socket_id', socket.id).single();
            if (data && !['SUBMITTED', 'FORCE_SUBMITTED', 'AUTO_SUBMITTED', 'ENDED_BY_ADMIN'].includes(data.status)) {
                await supabase.from('student_attempts').update({ status: 'DISCONNECTED' }).eq('id', data.id);
                io.to('admin_room').emit('student_disconnected', { attemptId: data.id, socketId: socket.id });
                
                // Update all live maps
                for (const [, exam] of liveExams) {
                    if (exam.students.has(data.id)) {
                        const student = exam.students.get(data.id);
                        if (student && !['SUBMITTED', 'FORCE_SUBMITTED', 'AUTO_SUBMITTED', 'ENDED_BY_ADMIN'].includes(student.status)) {
                            student.status = 'DISCONNECTED';
                            io.to(`monitor:${exam.examId}`).emit('student_update', { attemptId: data.id, status: 'DISCONNECTED' });
                        }
                    }
                }
            }
        });
    });
};

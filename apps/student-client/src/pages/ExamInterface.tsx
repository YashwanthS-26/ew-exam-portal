import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { io, Socket } from 'socket.io-client';
import {
    saveAnswerLocal,
    markAnswersSynced,
    getAllAnswersForAttempt,
    getPendingAnswers,
    queueSecurityEventLocal,
    getQueuedSecurityEvents,
    removeQueuedSecurityEvents,
} from '../lib/db';
import {
    Clock, CheckCircle2, Wifi, WifiOff, RefreshCcw,
    Bookmark, ChevronLeft, ChevronRight, AlertTriangle,
    Flag, Circle, CheckCircle, Info, X, CloudCog, Lock, Calculator
} from 'lucide-react';
import ExamCalculator from '../components/ExamCalculator';

const SOCKET_URL = ((import.meta as any).env?.VITE_SOCKET_URL || (import.meta as any).env?.VITE_API_URL || 'https://ew-exam-portal-backend.onrender.com')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');
const API_URL = ((import.meta as any).env?.VITE_API_URL || 'https://ew-exam-portal-backend.onrender.com')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');

interface Option {
    id: string;
    text: string;
}

interface Question {
    id: string;
    text: string;
    options: Option[];
    marks: number;
    negativeMarks: number;
}

interface ExamInfo {
    id: string;
    title: string;
    exam_code: string;
    duration_minutes: number;
    show_results_to_students: boolean;
    lock_question_navigation?: boolean;
    calculator_enabled?: boolean;
    start_time?: string;
}

interface ExamSession {
    attemptId: string;
    exam: ExamInfo;
    questions: Question[];
    remaining_seconds?: number;
    last_question_index?: number;
    delivered_notifications?: number[];
    studentName: string;
    rollNumber: string;
    appVersion?: string;
    existingAnswers?: Record<string, string>;
}

const TIME_WARNING_THRESHOLDS = [1800, 600, 300, 120, 60] as const;

const getTimeThresholdMessage = (thresholdSec: number): string => {
    const mins = Math.round(thresholdSec / 60);
    return mins === 1 ? '1 minute remaining.' : `${mins} minutes remaining.`;
};

type QuestionStatus = 'not_visited' | 'answered' | 'marked_review' | 'current' | 'locked';

export default function ExamInterface() {
    const navigate = useNavigate();
    const socketRef = useRef<Socket | null>(null);

    const [session] = useState<ExamSession | null>(() => {
        try {
            const raw = sessionStorage.getItem('examSession');
            return raw ? JSON.parse(raw) : null;
        } catch { return null; }
    });

    const [currentIdx, setCurrentIdx] = useState(() => {
        if (!session || Boolean(session.exam?.lock_question_navigation)) return 0;
        const maxIdx = Math.max(0, (session.questions?.length || 1) - 1);
        const saved = typeof session.last_question_index === 'number' ? session.last_question_index : 0;
        return Math.min(Math.max(0, saved), maxIdx);
    });
    const [showCalculator, setShowCalculator] = useState(false);
    const [timeNotice, setTimeNotice] = useState<{ message: string; urgent: boolean } | null>(null);
    const [answers, setAnswers] = useState<Record<string, string | null>>({});
    const answersRef = useRef<Record<string, string | null>>({});

    const [markedForReview, setMarkedForReview] = useState<Set<string>>(new Set());
    const [timeLeft, setTimeLeft] = useState<number>(0);
    const [submitted, setSubmitted] = useState(false);
    const [result, setResult] = useState<any>(null);
    const [announcement, setAnnouncement] = useState<string | null>(null);
    const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
    const [violations, setViolations] = useState<string[]>([]);
    const [showViolationBanner, setShowViolationBanner] = useState(false);
    const [violationBannerText, setViolationBannerText] = useState<string>(
        'Security violation detected! This has been logged and reported to the teacher.'
    );
    const [syncQueueSize, setSyncQueueSize] = useState(0);
    const [syncErrorBanner, setSyncErrorBanner] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [online, setOnline] = useState(navigator.onLine);
    const [isOfflineGracePeriod, setIsOfflineGracePeriod] = useState(false);
    const [offlineCountdown, setOfflineCountdown] = useState(120); // 2-minute cooldown
    const autosaveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const isDirtyRef = useRef(false);
    const pendingQuestionIdsRef = useRef<Set<string>>(new Set());
    const syncInFlightRef = useRef<Promise<boolean> | null>(null);
    const consecutiveSyncFailuresRef = useRef(0);
    const submittingRef = useRef(false);
    const submittedRef = useRef(false);
    const currentIdxRef = useRef(currentIdx);
    const deliveredNotifsRef = useRef<Set<number>>(new Set());
    const timeNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const isElectron = typeof window !== 'undefined' && !!(window as any).electronAPI;

    const calculatorEnabled = Boolean(session?.exam?.calculator_enabled);

    useEffect(() => { answersRef.current = answers; }, [answers]);
    useEffect(() => { submittedRef.current = submitted; }, [submitted]);
    useEffect(() => { currentIdxRef.current = currentIdx; }, [currentIdx]);

    useEffect(() => {
        if (!session) { navigate('/'); }
    }, [session, navigate]);

    useEffect(() => {
        const up = () => setOnline(true);
        const down = () => setOnline(false);
        window.addEventListener('online', up);
        window.addEventListener('offline', down);
        return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
    }, []);

    useEffect(() => {
        if (!session) return;
        const remoteAnswers = session.existingAnswers || {};
        Promise.all([
            getAllAnswersForAttempt(session.attemptId),
            getPendingAnswers(session.attemptId),
        ]).then(async ([loaded, pendingRecords]) => {
            const merged = { ...remoteAnswers, ...loaded };
            for (const p of pendingRecords) {
                pendingQuestionIdsRef.current.add(p.questionId);
            }
            if (pendingQuestionIdsRef.current.size > 0) {
                isDirtyRef.current = true;
                setSyncQueueSize(pendingQuestionIdsRef.current.size);
            }
            // Ensure remote answers are persisted to local IndexedDB for offline resilience
            for (const [qid, opt] of Object.entries(remoteAnswers)) {
                if (loaded[qid] === undefined && opt) {
                    try {
                        await saveAnswerLocal(session.attemptId, qid, opt);
                        await markAnswersSynced([`${session.attemptId}_${qid}`]);
                    } catch (e) {
                        console.warn('[Hydration] Failed to save answer locally:', e);
                    }
                }
            }
            setAnswers(prev => {
                const finalAnswers = { ...prev, ...merged };
                answersRef.current = finalAnswers;
                if (Boolean(session.exam?.lock_question_navigation) && session.questions?.length > 0) {
                    const firstUnanswered = session.questions.findIndex(q => !finalAnswers[q.id]);
                    if (firstUnanswered !== -1) {
                        setCurrentIdx(firstUnanswered);
                    } else {
                        setCurrentIdx(session.questions.length - 1);
                    }
                }
                return finalAnswers;
            });
        });
    }, [session]);

    const flushQueuedSecurityEvents = useCallback(async () => {
        if (!session || submittedRef.current) return;
        try {
            const queued = await getQueuedSecurityEvents(session.attemptId);
            if (queued.length === 0) return;

            const res = await fetch(`${API_URL}/api/attempts/${session.attemptId}/security-events`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    events: queued.slice(0, 25).map(ev => ({
                        eventId: ev.id,
                        attemptId: ev.attemptId,
                        examId: ev.examId,
                        eventType: ev.eventType,
                        severity: ev.severity,
                        description: ev.description,
                        detectedAt: ev.detectedAt,
                        metadata: ev.metadata,
                    })),
                }),
                signal: AbortSignal.timeout(7000),
            });
            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                const ackIds: string[] = Array.isArray(data?.processedIds) ? data.processedIds : [];
                if (ackIds.length > 0) {
                    await removeQueuedSecurityEvents(ackIds);
                }
            }
        } catch {
            // Will retry on next reconnect / flush
        }
    }, [session]);

    const handleSecurityEvent = useCallback(async (ev: {
        id?: string;
        eventType: string;
        severity?: 'LOW' | 'MEDIUM' | 'HIGH';
        description?: string;
        detectedAt?: string;
        metadata?: Record<string, any>;
    }) => {
        if (!session || submittedRef.current) return;
        const eventId = ev.id || `${session.attemptId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const detectedAt = ev.detectedAt || new Date().toISOString();
        const description = ev.description || 'Security violation detected! This has been logged and reported to the teacher.';

        setViolations(prev => [...prev, ev.eventType]);
        setViolationBannerText(description);
        setShowViolationBanner(true);
        setTimeout(() => setShowViolationBanner(false), 5000);

        const record = {
            id: eventId,
            attemptId: session.attemptId,
            examId: session.exam.id,
            eventType: ev.eventType,
            severity: ev.severity || 'MEDIUM',
            description,
            detectedAt,
            metadata: ev.metadata,
        };

        await queueSecurityEventLocal(record).catch(() => {});

        const socket = socketRef.current;
        if (socket && socket.connected) {
            socket.timeout(2500).emit('security_event', {
                eventId,
                attemptId: session.attemptId,
                examId: session.exam.id,
                eventType: record.eventType,
                severity: record.severity,
                description: record.description,
                detectedAt: record.detectedAt,
                metadata: record.metadata,
            }, (err: any, ack?: { ok?: boolean; eventId?: string }) => {
                if (!err && ack?.ok) {
                    removeQueuedSecurityEvents([ack.eventId || eventId]).catch(() => {});
                }
            });
        }
    }, [session]);

    useEffect(() => {
        if (!session) return;
        const api = (window as any).electronAPI;
        if (isElectron && api) {
            api.startLockdown();
            if (api.onSecurityEvent) {
                api.onSecurityEvent((payload: any) => {
                    handleSecurityEvent(payload);
                });
            } else if (api.onExamViolation) {
                api.onExamViolation((violation: string) => {
                    handleSecurityEvent({ eventType: violation });
                });
            }
        }
        const noCtxMenu = (e: MouseEvent) => e.preventDefault();
        const noSelect = (e: Event) => e.preventDefault();
        document.addEventListener('contextmenu', noCtxMenu);
        document.addEventListener('selectstart', noSelect);
        return () => {
            document.removeEventListener('contextmenu', noCtxMenu);
            document.removeEventListener('selectstart', noSelect);
            if (isElectron && api) {
                api.removeSecurityEventListener?.();
                api.removeViolationListener?.();
                api.endLockdown();
            }
        };
    }, [session, isElectron, handleSecurityEvent]);

    useEffect(() => {
        if (!session) return;
        const totalDurationSec = (session.exam.duration_minutes || 30) * 60;
        const initialSec = (typeof session.remaining_seconds === 'number' && session.remaining_seconds > 0)
            ? session.remaining_seconds
            : totalDurationSec;
        setTimeLeft(initialSec);

        // Restore delivered time thresholds from session + localStorage so reconnects never duplicate warnings
        const merged = new Set<number>(
            Array.isArray(session.delivered_notifications) ? session.delivered_notifications : []
        );
        try {
            const rawNotifs = localStorage.getItem(`ew_time_notifs_${session.attemptId}`);
            if (rawNotifs) {
                const parsed = JSON.parse(rawNotifs);
                if (Array.isArray(parsed)) {
                    for (const t of parsed) {
                        if (typeof t === 'number' && Number.isFinite(t)) merged.add(t);
                    }
                }
            }
        } catch {}
        deliveredNotifsRef.current = merged;
    }, [session]);

    const showNonBlockingTimeNotice = useCallback((message: string, urgent = false) => {
        setTimeNotice({ message, urgent });
        if (timeNoticeTimerRef.current) clearTimeout(timeNoticeTimerRef.current);
        timeNoticeTimerRef.current = setTimeout(() => {
            setTimeNotice(null);
            timeNoticeTimerRef.current = null;
        }, 7000);
    }, []);

    const persistSessionMeta = useCallback(async (meta: { lastQuestionIndex?: number; deliveredNotifications?: number[] }) => {
        if (!session || submittedRef.current) return;
        try {
            await fetch(`${API_URL}/api/attempts/${session.attemptId}/answers`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    answers: [],
                    ...meta,
                }),
                signal: AbortSignal.timeout(6000),
            });
        } catch {}
    }, [session]);

    useEffect(() => {
        if (submitted) return;
        const timer = setInterval(() => {
            setTimeLeft(prev => {
                if (prev <= 1) {
                    clearInterval(timer);
                    handleSubmit(true, 'timeout');
                    return 0;
                }
                const next = prev - 1;

                // Fire once-per-threshold notifications strictly on downward crossing of authoritative remaining clock
                for (const threshold of TIME_WARNING_THRESHOLDS) {
                    if (prev > threshold && next <= threshold && !deliveredNotifsRef.current.has(threshold)) {
                        deliveredNotifsRef.current.add(threshold);
                        const list = Array.from(deliveredNotifsRef.current);
                        if (session?.attemptId) {
                            try {
                                localStorage.setItem(`ew_time_notifs_${session.attemptId}`, JSON.stringify(list));
                            } catch {}
                        }
                        showNonBlockingTimeNotice(getTimeThresholdMessage(threshold), threshold <= 120);
                        persistSessionMeta({ deliveredNotifications: list });
                    }
                }

                try {
                    const raw = sessionStorage.getItem('examSession');
                    if (raw) {
                        const parsed = JSON.parse(raw);
                        parsed.remaining_seconds = next;
                        sessionStorage.setItem('examSession', JSON.stringify(parsed));
                    }
                } catch {}
                return next;
            });
        }, 1000);
        return () => clearInterval(timer);
    }, [submitted, session, showNonBlockingTimeNotice, persistSessionMeta]);

    // Sync active question index to sessionStorage & debounced backend recovery state
    useEffect(() => {
        if (!session || submitted) return;
        try {
            const raw = sessionStorage.getItem('examSession');
            if (raw) {
                const parsed = JSON.parse(raw);
                parsed.last_question_index = currentIdx;
                sessionStorage.setItem('examSession', JSON.stringify(parsed));
            }
        } catch {}
        const t = setTimeout(() => {
            persistSessionMeta({ lastQuestionIndex: currentIdx });
        }, 1500);
        return () => clearTimeout(t);
    }, [currentIdx, session, submitted, persistSessionMeta]);

    useEffect(() => {
        if (!session) return;
        const socket = io(SOCKET_URL, { transports: ['polling', 'websocket'] });
        socketRef.current = socket;
        socket.on('connect', () => {
            setOnline(true);
            socket.emit('join_exam', {
                examId: session.exam.id,
                attemptId: session.attemptId,
                name: session.studentName,
                rollNumber: session.rollNumber,
                appVersion: session.appVersion || '1.35',
            });
            flushQueuedSecurityEvents();
        });
        socket.on('connect_error', async () => {
            if (submittedRef.current) return;
            try {
                const res = await fetch(`${API_URL}/api/health`, { method: 'GET', signal: AbortSignal.timeout(2500), cache: 'no-store' });
                if (!res.ok) throw new Error('unhealthy');
            } catch {
                if (!submittedRef.current) {
                    setOnline(false);
                    setIsOfflineGracePeriod(prev => {
                        if (!prev) setOfflineCountdown(120);
                        return true;
                    });
                }
            }
        });
        socket.on('version_error', (data: any) => {
            alert(`Application Update Required: ${data?.details || data?.message || data?.error || 'Your application version is outdated.'}`);
            navigate('/');
        });
        socket.on('force_submit', () => handleSubmit(true));
        socket.on('end_student', () => {
            alert('Your exam session has been ended by the teacher.');
            navigate('/');
        });
        socket.on('announcement', (msg: string) => {
            setAnnouncement(msg);
            setTimeout(() => setAnnouncement(null), 8000);
        });
        socket.on('timer_extended', (payload: { attemptId: string; addedSeconds: number; newRemainingSeconds: number }) => {
            if (!payload || payload.attemptId !== session.attemptId || submittedRef.current) return;
            const nextSec = Math.max(1, Number(payload.newRemainingSeconds || 0));
            setTimeLeft(nextSec);

            // Recalculate future notification thresholds cleanly for extended time
            const filtered = Array.from(deliveredNotifsRef.current).filter(t => t >= nextSec);
            deliveredNotifsRef.current = new Set(filtered);
            try {
                localStorage.setItem(`ew_time_notifs_${session.attemptId}`, JSON.stringify(filtered));
                const raw = sessionStorage.getItem('examSession');
                if (raw) {
                    const parsed = JSON.parse(raw);
                    parsed.remaining_seconds = nextSec;
                    parsed.delivered_notifications = filtered;
                    sessionStorage.setItem('examSession', JSON.stringify(parsed));
                }
            } catch {}

            const minsAdded = Math.round((payload.addedSeconds || 0) / 60);
            showNonBlockingTimeNotice(`Exam time extended by +${minsAdded} minute${minsAdded === 1 ? '' : 's'} by administrator.`, false);
        });
        const heartbeat = setInterval(() => { socket.emit('heartbeat'); }, 30000);
        return () => {
            clearInterval(heartbeat);
            socket.disconnect();
        };
    }, [session]);

    const saveAnswer = useCallback((questionId: string, option: string | null) => {
        if (!session) return;
        pendingQuestionIdsRef.current.add(questionId);
        isDirtyRef.current = true;
        setSyncQueueSize(pendingQuestionIdsRef.current.size);
        saveAnswerLocal(session.attemptId, questionId, option).catch(e => {
            console.warn('[IndexedDB] Local answer persistence failed:', e);
        });
    }, [session]);

    const gatherPendingEntries = useCallback(async (): Promise<{ questionId: string; selectedOption: string | null }[]> => {
        if (!session) return [];
        const pendingRecords = await getPendingAnswers(session.attemptId).catch(() => []);
        const combinedIds = new Set<string>(pendingQuestionIdsRef.current);
        for (const r of pendingRecords) {
            combinedIds.add(r.questionId);
        }
        return Array.from(combinedIds).map(questionId => ({
            questionId,
            selectedOption: answersRef.current[questionId] ?? null,
        }));
    }, [session]);

    const syncPendingAnswers = useCallback(async (opts?: {
        maxRetries?: number;
        enterGraceOnFailure?: boolean;
    }): Promise<boolean> => {
        if (!session) return true;
        if (syncInFlightRef.current) {
            await syncInFlightRef.current;
        }

        const maxRetries = opts?.maxRetries ?? 1;
        const enterGraceOnFailure = opts?.enterGraceOnFailure ?? true;

        const runSync = async (): Promise<boolean> => {
            let attempt = 0;
            while (attempt < maxRetries) {
                const snapshot = await gatherPendingEntries();
                if (snapshot.length === 0) {
                    isDirtyRef.current = false;
                    setSyncQueueSize(0);
                    return true;
                }

                try {
                    setSyncQueueSize(snapshot.length);
                    const res = await fetch(`${API_URL}/api/attempts/${session.attemptId}/answers`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            answers: snapshot,
                            lastQuestionIndex: currentIdxRef.current,
                            deliveredNotifications: Array.from(deliveredNotifsRef.current),
                        }),
                        signal: AbortSignal.timeout(9000),
                    });

                    if (res.ok) {
                        consecutiveSyncFailuresRef.current = 0;
                        setSyncErrorBanner(null);
                        setOnline(true);
                        if (isOfflineGracePeriod) {
                            setIsOfflineGracePeriod(false);
                            setOfflineCountdown(120);
                        }

                        // Only mark items SYNCED if student didn't change them again while POST was in-flight
                        const syncedDbIds: string[] = [];
                        for (const item of snapshot) {
                            const currentVal = answersRef.current[item.questionId] ?? null;
                            if (currentVal === (item.selectedOption ?? null)) {
                                pendingQuestionIdsRef.current.delete(item.questionId);
                                syncedDbIds.push(`${session.attemptId}_${item.questionId}`);
                            }
                        }
                        if (syncedDbIds.length > 0) {
                            await markAnswersSynced(syncedDbIds).catch(() => {});
                        }

                        const remaining = pendingQuestionIdsRef.current.size;
                        isDirtyRef.current = remaining > 0;
                        setSyncQueueSize(remaining);

                        // Monitoring-only notification (non-blocking)
                        const socket = socketRef.current;
                        if (socket?.connected && session.exam.id) {
                            const allAnsweredSnapshot = Object.entries(answersRef.current)
                                .map(([questionId, selectedOption]) => ({ questionId, selectedOption: selectedOption ?? null }));
                            socket.emit('sync_batch', {
                                attemptId: session.attemptId,
                                examId: session.exam.id,
                                answers: allAnsweredSnapshot,
                            }, () => {});
                        }

                        // If student edited another answer mid-request, loop will send delta cleanly if retries allow
                        if (remaining === 0) return true;
                    } else if (res.status === 403) {
                        const errData = await res.json().catch(() => ({}));
                        if (errData?.terminal) {
                            // Attempt is already finalized on server; prevent endless retry storms
                            pendingQuestionIdsRef.current.clear();
                            isDirtyRef.current = false;
                            setSyncQueueSize(0);
                            return true;
                        }
                        throw new Error(errData?.error || `HTTP ${res.status}`);
                    } else {
                        throw new Error(`HTTP ${res.status}`);
                    }
                } catch (err) {
                    attempt++;
                    console.warn(`[SyncWorker] Answer sync attempt ${attempt}/${maxRetries} failed:`, err);
                    consecutiveSyncFailuresRef.current += 1;
                    if (enterGraceOnFailure && consecutiveSyncFailuresRef.current >= 2 && !submittedRef.current) {
                        setOnline(false);
                        setIsOfflineGracePeriod(prev => {
                            if (!prev) setOfflineCountdown(120);
                            return true;
                        });
                    }
                    if (attempt < maxRetries) {
                        const backoff = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
                        await new Promise(r => setTimeout(r, backoff));
                    }
                }
            }
            return false;
        };

        const p = runSync().finally(() => {
            if (syncInFlightRef.current === p) {
                syncInFlightRef.current = null;
            }
        });
        syncInFlightRef.current = p;
        return p;
    }, [session, gatherPendingEntries, isOfflineGracePeriod]);

    useEffect(() => {
        if (submitted || !session) return;
        let isCancelled = false;

        const scheduleLoop = async () => {
            if (isCancelled || submittedRef.current) return;
            if (isDirtyRef.current || pendingQuestionIdsRef.current.size > 0) {
                await syncPendingAnswers({ maxRetries: 1, enterGraceOnFailure: true });
            }
            if (!isCancelled && !submittedRef.current) {
                const jitter = Math.floor(Math.random() * 3000);
                autosaveRef.current = setTimeout(scheduleLoop, 5000 + jitter) as any;
            }
        };

        const initialJitter = Math.floor(Math.random() * 2000);
        autosaveRef.current = setTimeout(scheduleLoop, 4000 + initialJitter) as any;

        return () => {
            isCancelled = true;
            if (autosaveRef.current) clearTimeout(autosaveRef.current as any);
        };
    }, [submitted, session, syncPendingAnswers]);

    const handleSelectOption = (questionId: string, optId: string) => {
        const next = { ...answersRef.current, [questionId]: optId };
        answersRef.current = next;
        setAnswers(next);
        saveAnswer(questionId, optId);
    };

    const handleClearAnswer = (questionId: string) => {
        const next = { ...answersRef.current, [questionId]: null };
        answersRef.current = next;
        setAnswers(next);
        saveAnswer(questionId, null);
    };

    const toggleMarkForReview = (questionId: string) => {
        setMarkedForReview(prev => {
            const next = new Set(prev);
            if (next.has(questionId)) next.delete(questionId);
            else next.add(questionId);
            return next;
        });
    };

    const handleSubmit = async (auto = false, reason = 'normal') => {
        if (submittedRef.current || submittingRef.current) return;
        submittingRef.current = true;
        setIsSubmitting(true);
        setShowSubmitConfirm(false);
        setSyncErrorBanner(null);
        if (autosaveRef.current) clearTimeout(autosaveRef.current as any);

        try {
            // Step 1: Synchronize all pending answers with retries BEFORE submitting
            const allPendingSynced = await syncPendingAnswers({
                maxRetries: 5,
                enterGraceOnFailure: false,
            });

            const unsyncedAfterRetries = allPendingSynced ? [] : await gatherPendingEntries();

            // Manual submit must NEVER silently submit incomplete/outdated answers
            if (unsyncedAfterRetries.length > 0 && !auto) {
                const msg = `${unsyncedAfterRetries.length} answer(s) could not be synchronized to the server due to network issues. Your responses remain safely saved on this device. Please verify your connection and click Submit Examination again.`;
                setSyncErrorBanner(msg);
                alert(msg);
                return;
            }

            let confirmed = false;
            let submissionErrorMsg = '';
            const socket = socketRef.current;

            // Step 2: Use Socket submit ONLY when all pending answers are already persisted
            if (unsyncedAfterRetries.length === 0 && socket && socket.connected && session) {
                const socketResult = await new Promise<{ success: boolean; rejected?: boolean; error?: string; result?: any }>((resolve) => {
                    const cleanup = () => {
                        clearTimeout(timer);
                        socket.off('exam_submitted', onSubmitted);
                        socket.off('exam_submission_failed', onFailed);
                    };

                    const timer = setTimeout(() => {
                        cleanup();
                        resolve({ success: false });
                    }, 3000);

                    const onSubmitted = (data: any) => {
                        cleanup();
                        resolve({ success: true, result: data?.result });
                    };

                    const onFailed = (data: any) => {
                        cleanup();
                        resolve({ success: false, rejected: true, error: data?.error });
                    };

                    socket.once('exam_submitted', onSubmitted);
                    socket.once('exam_submission_failed', onFailed);
                    socket.emit('submit_exam', {
                        attemptId: session.attemptId,
                        examId: session.exam.id,
                        reason,
                    });
                });

                if (socketResult.success) {
                    confirmed = true;
                    if (socketResult.result && session.exam.show_results_to_students) {
                        setResult(socketResult.result);
                    }
                } else if (socketResult.rejected && !auto && socketResult.error) {
                    submissionErrorMsg = socketResult.error;
                }
            }

            // Step 3: HTTP Fallback (bundles any unsaved pending answers cleanly for atomic auto-submit recovery)
            if (!confirmed && !submissionErrorMsg && session) {
                console.warn('[SUBMIT] Initiating HTTP submit fallback to /api/attempts/:attemptId/submit');
                let httpRetries = 0;
                const maxHttpRetries = 3;
                while (!confirmed && httpRetries < maxHttpRetries) {
                    try {
                        const res = await fetch(`${API_URL}/api/attempts/${session.attemptId}/submit`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                reason,
                                ...(unsyncedAfterRetries.length > 0 ? { answers: unsyncedAfterRetries } : {}),
                            }),
                            signal: AbortSignal.timeout(9000),
                        });
                        const data = await res.json().catch(() => ({}));
                        if (res.ok) {
                            confirmed = true;
                            if (unsyncedAfterRetries.length > 0) {
                                const syncedIds = unsyncedAfterRetries
                                    .filter(a => (answersRef.current[a.questionId] ?? null) === (a.selectedOption ?? null))
                                    .map(a => {
                                        pendingQuestionIdsRef.current.delete(a.questionId);
                                        return `${session.attemptId}_${a.questionId}`;
                                    });
                                if (syncedIds.length > 0) {
                                    await markAnswersSynced(syncedIds).catch(() => {});
                                }
                            }
                            if (data.result && session.exam.show_results_to_students) {
                                setResult(data.result);
                            }
                        } else if (res.status >= 400 && res.status < 500 && !auto) {
                            submissionErrorMsg = data?.error || `Submission rejected (${res.status})`;
                            break;
                        } else {
                            throw new Error(data?.error || `HTTP ${res.status}`);
                        }
                    } catch (err) {
                        httpRetries++;
                        if (httpRetries < maxHttpRetries) {
                            await new Promise(r => setTimeout(r, 1000 * httpRetries));
                        }
                    }
                }
            }

            if (confirmed) {
                submittedRef.current = true;
                setSubmitted(true);
                sessionStorage.removeItem('examSession');
            } else {
                const failureText = submissionErrorMsg ||
                    'Submission could not be confirmed by the server due to network issues. Your answers are saved safely on this machine. Please check your connection and click Submit Examination again.';
                setSyncErrorBanner(failureText);
                alert(failureText);
            }
        } finally {
            setIsSubmitting(false);
            submittingRef.current = false;
        }
    };

    const pushAllAnswersNow = useCallback(async () => {
        await syncPendingAnswers({ maxRetries: 2, enterGraceOnFailure: false });
    }, [syncPendingAnswers]);

    // Handle offline event & 2-minute cooldown window
    useEffect(() => {
        if (submitted || !session) return;

        const handleOffline = () => {
            console.warn('[Network] Offline detected. Initiating 2-minute reconnection grace period.');
            setIsOfflineGracePeriod(true);
            setOfflineCountdown(120);
        };

        const handleOnline = async () => {
            console.log('[Network] Online detected! Restoring active session...');
            setIsOfflineGracePeriod(false);
            setOfflineCountdown(120);
            if (socketRef.current && !socketRef.current.connected) {
                socketRef.current.connect();
            }
            await pushAllAnswersNow();
        };

        window.addEventListener('offline', handleOffline);
        window.addEventListener('online', handleOnline);

        return () => {
            window.removeEventListener('offline', handleOffline);
            window.removeEventListener('online', handleOnline);
        };
    }, [submitted, session, pushAllAnswersNow]);

    // Active probe and countdown timer when in offline grace period
    useEffect(() => {
        if (!isOfflineGracePeriod || submitted) return;

        const timer = setInterval(() => {
            setOfflineCountdown(prev => {
                if (prev <= 1) {
                    clearInterval(timer);
                    console.error('[Network] 2-minute offline cooldown expired. Auto-submitting exam.');
                    handleSubmit(true, 'network_lost');
                    return 0;
                }
                return prev - 1;
            });
        }, 1000);

        // Active connectivity probe every 3 seconds to auto-recover immediately
        const probeInterval = setInterval(async () => {
            try {
                const res = await fetch(`${API_URL}/api/health`, {
                    method: 'GET',
                    signal: AbortSignal.timeout(2500),
                    cache: 'no-store'
                });
                if (res.ok) {
                    console.log('[Network Probe] Health check passed. Connection restored!');
                    setIsOfflineGracePeriod(false);
                    setOfflineCountdown(120);
                    if (socketRef.current && !socketRef.current.connected) {
                        socketRef.current.connect();
                    }
                    await pushAllAnswersNow();
                }
            } catch {
                // Connection still not back, wait for next probe
            }
        }, 3000);

        return () => {
            clearInterval(timer);
            clearInterval(probeInterval);
        };
    }, [isOfflineGracePeriod, submitted, pushAllAnswersNow]);

    useEffect(() => {
        if (!isElectron || submitted || !session) return;
        const api = (window as any).electronAPI;
        if (api?.onBeforeQuit) {
            api.onBeforeQuit(async () => {
                try {
                    await handleSubmit(true, 'app_closed');
                } finally {
                    api?.notifyBeforeQuitDone?.();
                }
            });
        }
        return () => api?.removeBeforeQuitListener?.();
    }, [isElectron, submitted, session]);

    const formatTime = (secs: number) => {
        const h = Math.floor(secs / 3600);
        const m = Math.floor((secs % 3600) / 60);
        const s = secs % 60;
        if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };

    if (!session) return null;

    const questions = session.questions || [];

    if (questions.length === 0) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6 font-sans">
                <div className="bg-white border border-slate-200 rounded-3xl p-8 max-w-md w-full text-center shadow-lg">
                    <div className="w-16 h-16 bg-amber-50 border border-amber-200 rounded-2xl flex items-center justify-center mx-auto mb-4 text-amber-500">
                        <AlertTriangle size={36} />
                    </div>
                    <h2 className="text-xl font-bold text-slate-900 mb-2">No Questions Loaded</h2>
                    <p className="text-slate-500 text-sm mb-6 leading-relaxed">
                        The examination questions could not be loaded for this session. Please reconnect or contact your invigilator.
                    </p>
                    <button
                        onClick={() => {
                            sessionStorage.removeItem('examSession');
                            navigate('/');
                        }}
                        className="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-semibold transition-colors cursor-pointer"
                    >
                        Return to Login
                    </button>
                </div>
            </div>
        );
    }

    const currentQ = questions[Math.min(currentIdx, questions.length - 1)];
    const isNavLocked = Boolean(session.exam?.lock_question_navigation);
    const isCurrentAnswered = Boolean(currentQ && answers[currentQ.id] !== null && answers[currentQ.id] !== undefined && answers[currentQ.id] !== '');

    const answeredCount = Object.values(answers).filter(v => v !== null && v !== undefined && v !== '').length;

    // ─── SUBMITTED SCREEN ──────────────────────────────────────────────────────────
    if (submitted) {
        return (
            <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 font-sans">
                <div className="bg-white border border-slate-200 rounded-3xl p-10 text-center shadow-lg w-[440px] max-w-full">
                    <div className="w-20 h-20 bg-emerald-50 rounded-full flex items-center justify-center mx-auto mb-6">
                        <CheckCircle2 className="text-emerald-500" size={40} />
                    </div>
                    <h2 className="text-2xl font-bold text-slate-900 mb-2">Exam Submitted</h2>
                    <p className="text-slate-500 mb-8">Your responses have been successfully recorded.</p>
                    
                    {result && (
                        <div className="bg-slate-50 border border-slate-100 rounded-2xl p-6 mb-8 text-left">
                            <p className="text-slate-500 text-sm font-semibold uppercase tracking-wider mb-2">Final Score</p>
                            <div className="flex items-baseline justify-between mb-3">
                                <div className="flex items-baseline gap-2">
                                    <span className="text-4xl font-bold text-slate-900">{result.score}</span>
                                    <span className="text-xl text-slate-400">/ {result.totalMarks}</span>
                                </div>
                                <span className="text-sm font-bold text-blue-600 bg-blue-50 border border-blue-100 px-2.5 py-1 rounded-md">
                                    {result.totalMarks > 0 ? ((result.score / result.totalMarks) * 100).toFixed(1) : 0}%
                                </span>
                            </div>
                            <div className="grid grid-cols-3 gap-2 text-xs text-slate-600 mb-4 bg-white p-3 rounded-xl border border-slate-100">
                                <div>
                                    <span className="text-slate-400 block mb-0.5">Correct</span>
                                    <span className="font-bold text-emerald-600 flex items-center gap-1"><CheckCircle2 size={13} className="text-emerald-500"/> {result.correct}</span>
                                </div>
                                <div>
                                    <span className="text-slate-400 block mb-0.5">Attempted</span>
                                    <span className="font-bold text-slate-700">{(result.correct || 0) + (result.incorrect || 0)}</span>
                                </div>
                                <div>
                                    <span className="text-slate-400 block mb-0.5">Skipped</span>
                                    <span className="font-bold text-slate-500 flex items-center gap-1"><Circle size={13} className="text-slate-400"/> {result.skipped}</span>
                                </div>
                            </div>
                            <div className="w-full bg-slate-200 rounded-full h-2 overflow-hidden">
                                <div className="h-full bg-blue-600 rounded-full" style={{ width: `${result.totalMarks > 0 ? Math.max(0, Math.min(100, (result.score / result.totalMarks) * 100)) : 0}%` }} />
                            </div>
                        </div>
                    )}
                    
                    <div className="flex gap-3">
                        <button onClick={() => navigate('/')} className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold py-3 rounded-xl transition-colors text-sm">
                            Home
                        </button>
                        {isElectron && (
                            <button onClick={() => { (window as any).electronAPI.endLockdown(); (window as any).electronAPI.quitApp(); }}
                                className="flex-[2] bg-blue-600 hover:bg-blue-700 text-white font-semibold py-3 rounded-xl transition-colors text-sm">
                                Quit Application
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    const getQStatus = (q: Question, idx: number): QuestionStatus => {
        if (idx === currentIdx) return 'current';
        if (isNavLocked) {
            if (idx < currentIdx || (answers[q.id] !== null && answers[q.id] !== undefined && answers[q.id] !== '')) {
                return 'answered';
            }
            return 'locked';
        }
        if (answers[q.id] !== null && answers[q.id] !== undefined && answers[q.id] !== '') return 'answered';
        if (markedForReview.has(q.id)) return 'marked_review';
        return 'not_visited';
    };

    // Note: 'current' state overrides the border and color entirely.
    const statusClasses: Record<QuestionStatus, string> = {
        current:       'bg-blue-600 text-white border-blue-600 shadow-md shadow-blue-200',
        answered:      'bg-emerald-100 text-emerald-800 border-emerald-200 hover:bg-emerald-200',
        marked_review: 'bg-amber-100 text-amber-800 border-amber-200 hover:bg-amber-200',
        not_visited:   'bg-white text-slate-600 border-slate-200 hover:bg-slate-50',
        locked:        'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed opacity-60',
    };

    const timerClass = timeLeft < 300 ? 'text-red-600 bg-red-50 border-red-100' : timeLeft < 600 ? 'text-amber-600 bg-amber-50 border-amber-100' : 'text-slate-800 bg-slate-50 border-slate-200';

    return (
        <div className="h-screen flex flex-col bg-slate-50 font-sans text-slate-900 overflow-hidden select-none">
            
            {/* ─── TOP HEADER ──────────────────────────────────────────────────────── */}
            <header className="h-16 bg-white border-b border-slate-200 flex items-center justify-between px-6 shrink-0 z-10 relative">
                <div className="flex items-center gap-4">
                    <img src="./app-logo.png" alt="EW SHIKEN Logo" className="h-[48px] w-auto object-contain shrink-0 scale-110 origin-left" />
                    <div>
                        <h1 className="font-bold text-slate-900 text-lg leading-tight">{session.exam.title}</h1>
                        <div className="flex items-center gap-2 text-slate-500 text-xs">
                            <span className="font-semibold">{session.studentName}</span>
                            <span className="w-1 h-1 rounded-full bg-slate-300" />
                            <span>{session.rollNumber}</span>
                            <span className="w-1 h-1 rounded-full bg-slate-300" />
                            <span>{session.exam.exam_code}</span>
                        </div>
                    </div>
                </div>

                <div className="flex items-center gap-3">
                    {calculatorEnabled && (
                        <button
                            type="button"
                            onClick={() => setShowCalculator(prev => !prev)}
                            className={`font-semibold px-3.5 py-2 rounded-xl transition-colors text-sm border flex items-center gap-2 ${
                                showCalculator
                                    ? 'bg-slate-900 text-white border-slate-900'
                                    : 'bg-white hover:bg-slate-100 text-slate-700 border-slate-200 shadow-sm'
                            }`}
                            title="Open Scientific Calculator"
                        >
                            <Calculator size={16} />
                            <span>Calculator</span>
                        </button>
                    )}
                    {!isNavLocked ? (
                        <button
                            onClick={() => setShowSubmitConfirm(true)}
                            className="bg-blue-600 hover:bg-blue-700 text-white font-semibold px-6 py-2.5 rounded-xl transition-colors text-sm shadow-sm"
                        >
                            Submit Examination
                        </button>
                    ) : (
                        currentIdx === questions.length - 1 && isCurrentAnswered ? (
                            <button
                                onClick={() => setShowSubmitConfirm(true)}
                                className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-6 py-2.5 rounded-xl transition-colors text-sm shadow-sm"
                            >
                                Submit Examination
                            </button>
                        ) : (
                            <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-100 border border-slate-200 text-slate-700 text-xs font-semibold">
                                <Lock size={12} className="text-amber-600" />
                                <span>Sequential Mode &bull; Q {currentIdx + 1}/{questions.length}</span>
                            </div>
                        )
                    )}
                </div>
            </header>

            {/* ─── BANNERS ──────────────────────────────────────────────────────────── */}
            {isOfflineGracePeriod && (
                <div className="bg-amber-600 text-white px-6 py-3 flex items-center justify-between shrink-0 shadow-md">
                    <div className="flex items-center gap-3">
                        <WifiOff size={20} className="shrink-0 text-amber-200" />
                        <div>
                            <p className="font-bold text-sm">Network Connection Lost — Reconnecting</p>
                            <p className="text-xs text-amber-100 font-medium">
                                Your answers are safely saved locally on this machine. Session will end automatically in <strong>{formatTime(offlineCountdown)}</strong> if network is not restored.
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 bg-amber-700/80 px-3.5 py-1.5 rounded-lg text-xs font-mono font-bold tracking-wider">
                        <RefreshCcw size={14} className="animate-spin text-amber-200" />
                        <span>{formatTime(offlineCountdown)}</span>
                    </div>
                </div>
            )}

            {announcement && (
                <div className="bg-amber-50 border-b border-amber-200 px-6 py-3 flex items-center gap-3 shrink-0">
                    <Info className="text-amber-600" size={18} />
                    <p className="text-amber-900 text-sm font-medium">{announcement}</p>
                    <button onClick={() => setAnnouncement(null)} className="ml-auto text-amber-500 hover:text-amber-700"><X size={16}/></button>
                </div>
            )}

            {timeNotice && (
                <div className={`px-6 py-2.5 flex items-center gap-3 shrink-0 border-b ${
                    timeNotice.urgent
                        ? 'bg-red-600 text-white border-red-700'
                        : 'bg-indigo-600 text-white border-indigo-700'
                }`}>
                    <Clock size={18} className="shrink-0" />
                    <p className="text-sm font-bold">{timeNotice.message}</p>
                    <button onClick={() => setTimeNotice(null)} className="ml-auto text-white/80 hover:text-white">
                        <X size={16} />
                    </button>
                </div>
            )}

            {syncErrorBanner && (
                <div className="bg-red-50 border-b border-red-200 px-6 py-3 flex items-center gap-3 shrink-0">
                    <AlertTriangle className="text-red-600 shrink-0" size={18} />
                    <p className="text-red-900 text-sm font-medium">{syncErrorBanner}</p>
                    <button onClick={() => setSyncErrorBanner(null)} className="ml-auto text-red-500 hover:text-red-700"><X size={16}/></button>
                </div>
            )}

            {showViolationBanner && (
                <div className="bg-red-50 border-b border-red-200 px-6 py-3 flex items-center gap-3 shrink-0">
                    <AlertTriangle className="text-red-600" size={18} />
                    <p className="text-red-900 text-sm font-bold">{violationBannerText}</p>
                    <button onClick={() => setShowViolationBanner(false)} className="ml-auto text-red-500 hover:text-red-700"><X size={16}/></button>
                </div>
            )}

            {isSubmitting && (
                <div className="fixed inset-0 bg-white/80 backdrop-blur-sm z-[60] flex items-center justify-center p-4">
                    <div className="bg-white border border-slate-200 rounded-2xl p-8 shadow-xl flex flex-col items-center text-center w-[320px] max-w-full">
                        <RefreshCcw className="animate-spin text-blue-600 mb-4" size={32} />
                        <h3 className="text-slate-900 font-bold text-xl mb-1">Submitting Exam</h3>
                        <p className="text-slate-500 text-sm">Synchronizing your responses securely...</p>
                    </div>
                </div>
            )}

            {/* ─── MAIN 3-PANEL LAYOUT ──────────────────────────────────────────────── */}
            <div className="flex-1 flex overflow-hidden">
                
                {/* LEFT: Question Navigator */}
                <aside className="w-[280px] bg-white border-r border-slate-200 flex flex-col shrink-0 z-0">
                    <div className="p-5 border-b border-slate-100">
                        <div className="flex items-center justify-between mb-3">
                            <h2 className="font-bold text-slate-800 text-sm uppercase tracking-wider">Navigator</h2>
                            {isNavLocked && (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded border border-amber-200 uppercase">
                                    <Lock size={10} /> Locked
                                </span>
                            )}
                        </div>
                        {isNavLocked ? (
                            <div className="grid grid-cols-2 gap-2 text-xs font-medium text-slate-600">
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-emerald-500" /> Answered</span>
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-blue-600" /> Current</span>
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-slate-300" /> Locked</span>
                            </div>
                        ) : (
                            <div className="grid grid-cols-2 gap-3 text-xs font-medium text-slate-600">
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-emerald-500" /> Answered</span>
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-amber-500" /> Marked</span>
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-slate-300" /> Unanswered</span>
                                <span className="flex items-center gap-2"><div className="w-2.5 h-2.5 rounded-full bg-blue-600" /> Current</span>
                            </div>
                        )}
                    </div>
                    
                    <div className="flex-1 overflow-y-auto p-5 custom-scrollbar">
                        <div className="grid grid-cols-5 gap-2.5">
                            {questions.map((q, idx) => {
                                const status = getQStatus(q, idx);
                                return (
                                    <button
                                        key={q.id}
                                        disabled={isNavLocked}
                                        onClick={isNavLocked ? undefined : () => setCurrentIdx(idx)}
                                        className={`w-full aspect-square flex items-center justify-center rounded-xl font-bold text-sm border transition-all ${statusClasses[status]} ${isNavLocked ? 'cursor-default pointer-events-none' : ''}`}
                                    >
                                        {idx + 1}
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                </aside>

                {/* CENTER: Question Content */}
                <main className="flex-1 flex flex-col bg-slate-50 relative overflow-y-auto custom-scrollbar">
                    {currentQ ? (
                        <div className="w-[896px] max-w-full mx-auto p-8 flex flex-col gap-6 flex-1">
                            
                            {/* Question Header */}
                            <div className="flex items-center justify-between pb-4 border-b border-slate-200">
                                <div className="flex items-center gap-4">
                                    <h2 className="text-2xl font-bold text-slate-900">Question {currentIdx + 1}</h2>
                                    <div className="flex items-center gap-2 text-xs font-semibold">
                                        <span className="bg-slate-100 text-slate-600 px-2 py-1 rounded-md border border-slate-200">{currentQ.marks} Mark{currentQ.marks !== 1 ? 's' : ''}</span>
                                        {currentQ.negativeMarks > 0 && (
                                            <span className="bg-red-50 text-red-600 px-2 py-1 rounded-md border border-red-100">-{currentQ.negativeMarks}</span>
                                        )}
                                    </div>
                                </div>
                                {!isNavLocked && (
                                    <button
                                        onClick={() => toggleMarkForReview(currentQ.id)}
                                        className={`flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-all border ${
                                            markedForReview.has(currentQ.id) 
                                            ? 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100' 
                                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                        }`}
                                    >
                                        <Bookmark size={18} fill={markedForReview.has(currentQ.id) ? 'currentColor' : 'none'} />
                                        {markedForReview.has(currentQ.id) ? 'Marked for Review' : 'Mark for Review'}
                                    </button>
                                )}
                            </div>

                            {/* Question Text */}
                            <div className="text-slate-800 text-lg leading-relaxed mb-2 whitespace-pre-wrap">
                                {currentQ.text}
                            </div>

                            {/* Options */}
                            <div className="flex flex-col gap-3">
                                {(currentQ.options || []).map((opt, i) => {
                                    const selected = answers[currentQ.id] === opt.id;
                                    const char = String.fromCharCode(65 + i); // A, B, C, D...
                                    return (
                                        <button
                                            key={opt.id}
                                            onClick={() => handleSelectOption(currentQ.id, opt.id)}
                                            className={`group flex items-start gap-4 p-5 rounded-2xl border transition-all text-left w-full ${
                                                selected
                                                    ? 'bg-blue-50/50 border-blue-600 ring-1 ring-blue-600 shadow-sm'
                                                    : 'bg-white border-slate-200 hover:border-blue-300 hover:bg-slate-50 shadow-sm'
                                            }`}
                                        >
                                            <div className="pt-0.5 shrink-0">
                                                <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center transition-colors ${
                                                    selected ? 'border-blue-600 bg-blue-600' : 'border-slate-300 group-hover:border-blue-400'
                                                }`}>
                                                    {selected && <div className="w-2.5 h-2.5 bg-white rounded-full" />}
                                                </div>
                                            </div>
                                            <div className="flex gap-4 w-full items-start">
                                                <span className={`font-bold text-sm pt-0.5 ${selected ? 'text-blue-700' : 'text-slate-400'}`}>{char}.</span>
                                                <span className={`text-base leading-relaxed ${selected ? 'text-blue-900 font-medium' : 'text-slate-700'}`}>{opt.text}</span>
                                            </div>
                                        </button>
                                    );
                                })}
                            </div>

                            {/* Navigation Bar inside center panel */}
                            <div className="mt-auto pt-8 pb-4 flex items-center justify-between">
                                {!isNavLocked ? (
                                    <button
                                        onClick={() => setCurrentIdx(i => Math.max(0, i - 1))}
                                        disabled={currentIdx === 0}
                                        className="flex items-center gap-2 px-5 py-3 rounded-xl bg-white border border-slate-200 text-slate-700 font-semibold hover:bg-slate-50 hover:border-slate-300 transition-all disabled:opacity-40 disabled:pointer-events-none"
                                    >
                                        <ChevronLeft size={18} /> Previous
                                    </button>
                                ) : (
                                    <div className="text-xs text-slate-500 font-medium flex items-center gap-1.5 bg-slate-100 px-3 py-2 rounded-lg border border-slate-200">
                                        <Lock size={13} className="text-amber-600" />
                                        <span>Sequential Mode: Returning to previous questions is locked</span>
                                    </div>
                                )}
                                
                                <div className="flex gap-3">
                                    {answers[currentQ.id] && (
                                        <button
                                            onClick={() => handleClearAnswer(currentQ.id)}
                                            className="px-6 py-3 rounded-xl bg-white border border-slate-200 text-slate-500 font-semibold hover:bg-slate-50 hover:text-slate-700 transition-all"
                                        >
                                            Clear Response
                                        </button>
                                    )}
                                    {currentIdx === questions.length - 1 ? (
                                        <button
                                            onClick={() => setShowSubmitConfirm(true)}
                                            disabled={isNavLocked && !isCurrentAnswered}
                                            className="flex items-center gap-2 px-6 py-3 rounded-xl bg-emerald-500 text-white font-semibold hover:bg-emerald-600 transition-all shadow-sm disabled:opacity-40 disabled:pointer-events-none"
                                        >
                                            Submit <CheckCircle2 size={18} />
                                        </button>
                                    ) : (
                                        <button
                                            onClick={() => {
                                                if (isNavLocked && !isCurrentAnswered) {
                                                    return;
                                                }
                                                setCurrentIdx(i => Math.min(questions.length - 1, i + 1));
                                            }}
                                            disabled={isNavLocked && !isCurrentAnswered}
                                            className="flex items-center gap-2 px-6 py-3 rounded-xl bg-blue-600 text-white font-semibold hover:bg-blue-700 transition-all shadow-sm disabled:opacity-40 disabled:pointer-events-none"
                                        >
                                            Save & Next <ChevronRight size={18} />
                                        </button>
                                    )}
                                </div>
                            </div>
                        </div>
                    ) : (
                        <div className="flex-1 flex items-center justify-center text-slate-400">
                            Loading questions...
                        </div>
                    )}
                </main>

                {/* RIGHT: Information Panel */}
                <aside className="w-[280px] bg-white border-l border-slate-200 flex flex-col shrink-0">
                    <div className="p-6 border-b border-slate-100 flex flex-col items-center">
                        <div className={`flex items-center justify-center gap-2 px-6 py-4 border rounded-2xl w-full mb-2 shadow-sm ${timerClass}`}>
                            <Clock size={24} className={timeLeft < 300 ? "animate-pulse" : ""} />
                            <span className="font-mono text-3xl font-bold tracking-tight">{formatTime(timeLeft)}</span>
                        </div>
                        <p className="text-slate-400 text-xs font-semibold uppercase tracking-widest">Time Remaining</p>
                    </div>

                    <div className="p-6 border-b border-slate-100 space-y-4">
                        <h3 className="font-bold text-slate-800 text-sm uppercase tracking-wider mb-2">Exam Overview</h3>
                        <div className="flex justify-between items-center text-sm">
                            <span className="text-slate-500">Total Questions</span>
                            <span className="font-bold text-slate-800">{questions.length}</span>
                        </div>
                        <div className="flex justify-between items-center text-sm">
                            <span className="text-slate-500">Answered</span>
                            <span className="font-bold text-emerald-600">{answeredCount}</span>
                        </div>
                        <div className="flex justify-between items-center text-sm">
                            <span className="text-slate-500">Unanswered</span>
                            <span className="font-bold text-slate-800">{questions.length - answeredCount}</span>
                        </div>
                        <div className="w-full bg-slate-100 rounded-full h-2 mt-4 overflow-hidden">
                            <div className="h-full bg-emerald-500 rounded-full transition-all duration-300" style={{ width: `${(answeredCount / questions.length) * 100}%` }} />
                        </div>
                    </div>

                    <div className="mt-auto p-6 bg-slate-50 border-t border-slate-200 flex flex-col gap-3">
                        <div className="flex items-center gap-3">
                            {online ? <Wifi size={18} className="text-emerald-500" /> : <WifiOff size={18} className="text-red-500" />}
                            <span className="text-sm font-semibold text-slate-700">{online ? 'Connected' : 'Offline Mode'}</span>
                        </div>
                        <div className="flex items-center gap-3">
                            {syncQueueSize > 0 ? (
                                <>
                                    <CloudCog size={18} className="text-blue-500 animate-pulse" />
                                    <span className="text-sm font-semibold text-blue-600">Syncing...</span>
                                </>
                            ) : (
                                <>
                                    <CheckCircle size={18} className="text-emerald-500" />
                                    <span className="text-sm font-semibold text-emerald-600">All saved</span>
                                </>
                            )}
                        </div>
                    </div>
                </aside>

            </div>

            {/* ─── In-App Calculator (strictly gated on exam setting) ─────────── */}
            {calculatorEnabled && showCalculator && (
                <ExamCalculator onClose={() => setShowCalculator(false)} />
            )}

            {/* ─── Submit Confirm Modal ────────────────────────────────────── */}
            {showSubmitConfirm && (
                <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-sm z-50 flex items-center justify-center p-4">
                    <div className="bg-white border border-slate-200 rounded-2xl p-8 shadow-xl w-[384px] max-w-full">
                        <h3 className="text-slate-900 font-bold text-xl mb-2">Ready to Submit?</h3>
                        <p className="text-slate-600 text-sm mb-4">
                            You have answered <strong className="text-slate-900">{answeredCount}</strong> out of <strong className="text-slate-900">{questions.length}</strong> questions.
                        </p>
                        
                        {answeredCount < questions.length && (
                            <div className="bg-amber-50 border border-amber-200 p-3 rounded-xl mb-6 flex gap-3 items-start">
                                <AlertTriangle className="text-amber-500 shrink-0" size={18} />
                                <p className="text-amber-800 text-sm font-medium">
                                    {isNavLocked
                                        ? 'All questions must be answered sequentially before submitting.'
                                        : `${questions.length - answeredCount} question${questions.length - answeredCount !== 1 ? 's are' : ' is'} left unanswered.`}
                                </p>
                            </div>
                        )}
                        
                        <p className="text-slate-400 text-xs uppercase tracking-wider font-semibold mb-6">This action cannot be undone.</p>
                        
                        <div className="flex gap-3">
                            <button
                                onClick={() => setShowSubmitConfirm(false)}
                                className="flex-1 py-3 rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50 font-semibold transition-colors text-sm"
                            >
                                Continue Exam
                            </button>
                            <button
                                onClick={() => handleSubmit(false)}
                                disabled={isNavLocked && (answeredCount < questions.length || !isCurrentAnswered)}
                                className="flex-1 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold transition-colors text-sm shadow-sm disabled:opacity-40 disabled:pointer-events-none"
                            >
                                Submit Exam
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

import React, { useState, useEffect, useRef, useCallback } from 'react';
import jsQR from 'jsqr';
import { normalizeApiBase } from '../lib/api';
import {
    Camera,
    CheckCircle2,
    XCircle,
    RefreshCw,
    SwitchCamera,
    ShieldCheck,
    AlertTriangle,
    ArrowRight,
    Wifi,
    WifiOff,
    ScanLine,
    LogOut,
    Loader2,
} from 'lucide-react';

const API_BASE = normalizeApiBase(import.meta.env.VITE_API_URL);

type Step = 'invalid_link' | 'code' | 'scanner' | 'review';

interface AuthorizedExam {
    id: string;
    title: string;
    exam_code: string;
    status: string;
}

interface ScannedStudentCard {
    verificationId: string;
    attemptId: string;
    studentName: string;
    rollNumber: string;
    department?: string;
    examTitle: string;
    examCode: string;
    verificationStatus: 'PENDING' | 'SCANNED' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
    connectionStatus: 'CONNECTED' | 'DISCONNECTED';
    scannedAt?: string | null;
    decidedAt?: string | null;
}

export default function InvigilatorPortal() {
    const [bearerToken] = useState<string>(() => {
        const params = new URLSearchParams(window.location.search);
        return (params.get('token') || '').trim();
    });

    const [step, setStep] = useState<Step>(() => (bearerToken.length >= 20 ? 'code' : 'invalid_link'));
    const [examCode, setExamCode] = useState('');
    const [authorizedExam, setAuthorizedExam] = useState<AuthorizedExam | null>(null);
    const [codeLoading, setCodeLoading] = useState(false);
    const [codeError, setCodeError] = useState('');

    // Camera / Scanner refs & state
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const rafRef = useRef<number | null>(null);
    const scanBusyRef = useRef(false);
    const cameraSessionRef = useRef(0);
    const lastScanTickRef = useRef(0);

    const [cameraFacing, setCameraFacing] = useState<'environment' | 'user'>('environment');
    const [cameraDevices, setCameraDevices] = useState<MediaDeviceInfo[]>([]);
    const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
    const [cameraError, setCameraError] = useState('');
    const [cameraStarting, setCameraStarting] = useState(false);
    const [scanLoading, setScanLoading] = useState(false);
    const [scanError, setScanError] = useState('');

    // Verification Review state
    const [studentCard, setStudentCard] = useState<ScannedStudentCard | null>(null);
    const [actionLoading, setActionLoading] = useState<'approve' | 'reject' | null>(null);
    const [actionError, setActionError] = useState('');
    const [confirmReject, setConfirmReject] = useState(false);
    const [decisionNotice, setDecisionNotice] = useState('');

    const stopCamera = useCallback(() => {
        cameraSessionRef.current += 1;
        if (rafRef.current !== null) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(track => {
                try {
                    track.stop();
                } catch {}
            });
            streamRef.current = null;
        }
        if (videoRef.current) {
            try {
                videoRef.current.pause();
                videoRef.current.srcObject = null;
            } catch {}
        }
    }, []);

    useEffect(() => {
        return () => stopCamera();
    }, [stopCamera]);

    const invigilatorFetch = useCallback(async (path: string, body: Record<string, any>) => {
        const res = await fetch(`${API_BASE}/invigilator${path}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${bearerToken}`,
            },
            body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => ({}));
        return { ok: res.ok, status: res.status, data };
    }, [bearerToken]);

    const handleCodeSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setCodeError('');
        const trimmedCode = examCode.replace(/\s+/g, '').trim();
        if (!trimmedCode) {
            setCodeError('Please enter the examination code.');
            return;
        }

        setCodeLoading(true);
        try {
            const { ok, data } = await invigilatorFetch('/session', { exam_code: trimmedCode });
            if (!ok) {
                setCodeError(data?.error || 'Unable to authorize invigilator session.');
                setCodeLoading(false);
                return;
            }
            setAuthorizedExam(data.exam);
            setExamCode(trimmedCode);
            setStep('scanner');
        } catch {
            setCodeError('Cannot reach the server. Check your internet connection and retry.');
        } finally {
            setCodeLoading(false);
        }
    };

    const handleQrDetected = useCallback(async (rawQrText: string) => {
        if (scanBusyRef.current || !authorizedExam) return;
        scanBusyRef.current = true;
        stopCamera();
        setScanLoading(true);
        setScanError('');
        setActionError('');
        setDecisionNotice('');
        setConfirmReject(false);

        try {
            const { ok, data } = await invigilatorFetch('/scan', {
                exam_code: authorizedExam.exam_code,
                qr_token: rawQrText,
            });
            if (!ok) {
                setScanError(data?.error || 'Failed to validate QR code.');
                setScanLoading(false);
                return;
            }
            setStudentCard(data as ScannedStudentCard);
            if (data.verificationStatus === 'APPROVED') {
                setDecisionNotice('This student has already been approved.');
            } else if (data.verificationStatus === 'REJECTED') {
                setDecisionNotice('This student was previously rejected.');
            }
            setStep('review');
        } catch {
            setScanError('Network error while validating QR code. Please retry.');
        } finally {
            setScanLoading(false);
            scanBusyRef.current = false;
        }
    }, [authorizedExam, invigilatorFetch, stopCamera]);

    const acquireCameraStream = useCallback(async (): Promise<MediaStream> => {
        const primaryConstraints: MediaStreamConstraints = selectedDeviceId
            ? { video: { deviceId: { exact: selectedDeviceId } }, audio: false }
            : { video: { facingMode: { ideal: cameraFacing } }, audio: false };

        try {
            return await navigator.mediaDevices.getUserMedia(primaryConstraints);
        } catch (err: any) {
            const errName = err?.name || '';
            // Permission / hardware denied errors should not fall back silently
            if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
                throw err;
            }
            // Retry with unconstrained camera (handles iOS/Android constraint quirks & single-webcam devices)
            return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
    }, [cameraFacing, selectedDeviceId]);

    const startCamera = useCallback(async () => {
        stopCamera();
        const sessionId = ++cameraSessionRef.current;

        setCameraError('');
        setScanError('');
        setCameraStarting(true);
        scanBusyRef.current = false;

        const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
        if (!window.isSecureContext && !isLocalhost) {
            setCameraStarting(false);
            setCameraError('Camera access requires a secure HTTPS connection. Please open the Invigilator Portal over HTTPS.');
            return;
        }

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            setCameraStarting(false);
            setCameraError('Camera API is unavailable in this browser. Please open the link in Chrome or Safari.');
            return;
        }

        try {
            const stream = await acquireCameraStream();

            // If component unmounted or stopCamera was called while waiting on permission prompt, clean up immediately
            if (cameraSessionRef.current !== sessionId) {
                stream.getTracks().forEach(t => {
                    try { t.stop(); } catch {}
                });
                return;
            }

            streamRef.current = stream;

            // Populate available cameras after permission has been granted
            if (navigator.mediaDevices.enumerateDevices) {
                const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
                if (cameraSessionRef.current === sessionId) {
                    setCameraDevices(devices.filter(d => d.kind === 'videoinput'));
                }
            }

            const video = videoRef.current;
            if (!video) {
                setCameraStarting(false);
                return;
            }

            video.setAttribute('playsinline', 'true');
            video.muted = true;
            video.autoplay = true;
            video.srcObject = stream;

            // Safely start playback without treating benign AbortError races as a camera failure
            try {
                await video.play();
            } catch (playErr: any) {
                if (cameraSessionRef.current !== sessionId) return;
                if (playErr?.name !== 'AbortError') {
                    console.warn('[InvigilatorCamera] Non-fatal video.play notice:', playErr);
                }
            }

            if (cameraSessionRef.current !== sessionId) return;
            setCameraStarting(false);

            const tick = (now: number) => {
                if (cameraSessionRef.current !== sessionId || scanBusyRef.current) return;

                // Scan at ~12-15fps for responsive detection without overheating mobile CPUs
                if (now - lastScanTickRef.current >= 70) {
                    lastScanTickRef.current = now;
                    const v = videoRef.current;
                    const canvas = canvasRef.current;
                    if (v && canvas && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
                        const width = v.videoWidth;
                        const height = v.videoHeight;
                        if (canvas.width !== width || canvas.height !== height) {
                            canvas.width = width;
                            canvas.height = height;
                        }
                        const ctx = canvas.getContext('2d', { willReadFrequently: true });
                        if (ctx) {
                            ctx.drawImage(v, 0, 0, width, height);
                            const imgData = ctx.getImageData(0, 0, width, height);
                            const code = jsQR(imgData.data, width, height, {
                                inversionAttempts: 'attemptBoth',
                            });
                            if (code?.data) {
                                handleQrDetected(code.data);
                                return;
                            }
                        }
                    }
                }
                rafRef.current = requestAnimationFrame(tick);
            };
            rafRef.current = requestAnimationFrame(tick);
        } catch (err: any) {
            if (cameraSessionRef.current !== sessionId) return;
            setCameraStarting(false);
            const name = err?.name || '';
            if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
                setCameraError('Camera permission was denied. Allow camera permission in browser settings and tap Retry Camera.');
            } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
                setCameraError('No camera was found on this device.');
            } else if (name === 'NotReadableError' || name === 'TrackStartError') {
                setCameraError('Camera is busy in another app. Close other camera apps and tap Retry Camera.');
            } else {
                setCameraError(`Unable to start camera (${err?.message || name || 'unknown error'}). Tap Retry Camera.`);
            }
        }
    }, [acquireCameraStream, handleQrDetected, stopCamera]);

    useEffect(() => {
        if (step === 'scanner' && !scanError && !scanLoading) {
            startCamera();
        } else {
            stopCamera();
        }
        return () => stopCamera();
    }, [step, scanError, scanLoading, startCamera, stopCamera]);

    const handleSwitchCamera = () => {
        if (cameraDevices.length > 1) {
            const currentIdx = cameraDevices.findIndex(d => d.deviceId === selectedDeviceId);
            const nextIdx = (currentIdx + 1) % cameraDevices.length;
            setSelectedDeviceId(cameraDevices[nextIdx].deviceId);
        } else {
            setSelectedDeviceId('');
            setCameraFacing(prev => (prev === 'environment' ? 'user' : 'environment'));
        }
    };

    const handleDecision = async (decision: 'approve' | 'reject') => {
        if (!authorizedExam || !studentCard || actionLoading) return;
        setActionLoading(decision);
        setActionError('');

        try {
            const { ok, data } = await invigilatorFetch(`/${decision}`, {
                exam_code: authorizedExam.exam_code,
                verification_id: studentCard.verificationId,
            });

            if (!ok) {
                setActionError(data?.error || `Failed to ${decision} student.`);
                if (data?.verificationStatus) {
                    setStudentCard(prev => prev ? { ...prev, verificationStatus: data.verificationStatus } : null);
                }
                setConfirmReject(false);
                setActionLoading(null);
                return;
            }

            const updatedStatus = data.verificationStatus as ScannedStudentCard['verificationStatus'];
            setStudentCard(prev => prev ? {
                ...prev,
                verificationStatus: updatedStatus,
                decidedAt: data.decidedAt || new Date().toISOString(),
            } : null);
            setConfirmReject(false);
            setDecisionNotice(
                updatedStatus === 'APPROVED'
                    ? 'Student approved. Their Start Exam button is now enabled.'
                    : 'Student entry rejected. They cannot start the examination.'
            );
        } catch {
            setActionError('Network failure while sending decision. Please check connection and retry.');
        } finally {
            setActionLoading(null);
        }
    };

    const handleScanNext = () => {
        setStudentCard(null);
        setActionError('');
        setScanError('');
        setCameraError('');
        setDecisionNotice('');
        setConfirmReject(false);
        setStep('scanner');
    };

    const canDecide = studentCard && (studentCard.verificationStatus === 'PENDING' || studentCard.verificationStatus === 'SCANNED');

    return (
        <div className="min-h-screen w-full bg-slate-50 text-slate-900 font-sans flex flex-col">
            {/* Compact Mobile-First Header */}
            <header className="w-full bg-white border-b border-slate-200 px-4 py-3.5 flex items-center justify-between sticky top-0 z-30 shadow-sm">
                <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
                        <ShieldCheck size={18} />
                    </div>
                    <div className="min-w-0">
                        <h1 className="text-sm sm:text-base font-bold text-slate-900 truncate m-0 leading-tight">EW SHIKEN – Invigilator Portal</h1>
                        {authorizedExam ? (
                            <p className="text-xs text-slate-500 truncate mt-0.5">
                                {authorizedExam.title} · Code <span className="font-mono font-semibold text-slate-800">{authorizedExam.exam_code}</span>
                            </p>
                        ) : (
                            <p className="text-xs text-slate-500 mt-0.5">Hall Identity Verification</p>
                        )}
                    </div>
                </div>
                {authorizedExam && step !== 'code' && (
                    <button
                        type="button"
                        onClick={() => {
                            stopCamera();
                            setAuthorizedExam(null);
                            setStudentCard(null);
                            setStep('code');
                        }}
                        className="text-xs font-semibold text-slate-600 hover:text-slate-900 px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 flex items-center gap-1.5 shrink-0 ml-2"
                    >
                        <LogOut size={14} />
                        <span className="hidden sm:inline">Change Exam</span>
                    </button>
                )}
            </header>

            <main className="w-full flex-1 flex flex-col items-center justify-center px-4 py-6">
                {/* Invalid / Missing Bearer Link */}
                {step === 'invalid_link' && (
                    <div className="w-full max-w-[440px] mx-auto bg-white border border-red-200 rounded-2xl p-6 sm:p-8 shadow-sm text-center space-y-4">
                        <div className="w-14 h-14 bg-red-50 border border-red-100 rounded-xl flex items-center justify-center mx-auto text-red-600">
                            <AlertTriangle size={28} />
                        </div>
                        <h2 className="text-xl font-bold text-slate-900">Invigilator Link Required</h2>
                        <p className="text-sm text-slate-600 leading-relaxed">
                            This portal can only be accessed using an authorized invigilator link generated by the examination administrator.
                        </p>
                    </div>
                )}

                {/* Step 1: Enter Exam Code */}
                {step === 'code' && (
                    <div className="w-full max-w-[440px] mx-auto bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-sm">
                        <h2 className="text-xl font-bold text-slate-900 mb-1.5">Enter Examination Code</h2>
                        <p className="text-sm text-slate-500 mb-6 leading-relaxed">
                            Confirm the examination code you are invigilating to launch the QR scanner.
                        </p>

                        {codeError && (
                            <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3.5 mb-5 flex items-start gap-2.5 text-sm">
                                <XCircle size={18} className="text-red-600 shrink-0 mt-0.5" />
                                <span>{codeError}</span>
                            </div>
                        )}

                        <form onSubmit={handleCodeSubmit} className="space-y-5">
                            <div>
                                <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">
                                    Exam Code
                                </label>
                                <input
                                    type="text"
                                    inputMode="numeric"
                                    value={examCode}
                                    onChange={e => setExamCode(e.target.value.toUpperCase())}
                                    placeholder="e.g. 1234"
                                    required
                                    autoFocus
                                    className="w-full bg-slate-50 border border-slate-300 rounded-xl px-4 py-3.5 text-center text-xl font-mono font-bold tracking-widest text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:border-slate-900"
                                />
                            </div>
                            <button
                                type="submit"
                                disabled={codeLoading}
                                className="w-full py-3.5 px-4 bg-slate-900 hover:bg-black text-white font-semibold rounded-xl text-base flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
                            >
                                {codeLoading ? <Loader2 size={20} className="animate-spin" /> : null}
                                <span>{codeLoading ? 'Validating...' : 'Continue'}</span>
                                {!codeLoading && <ArrowRight size={18} />}
                            </button>
                        </form>
                    </div>
                )}

                {/* Step 2: Compact Mobile Camera QR Scanner */}
                {step === 'scanner' && (
                    <div className="w-full max-w-[440px] mx-auto bg-white border border-slate-200 rounded-2xl p-5 sm:p-6 shadow-sm space-y-5">
                        <div className="flex items-center justify-between gap-3">
                            <div>
                                <h2 className="text-lg font-bold text-slate-900">Scan Student QR Code</h2>
                                <p className="text-xs text-slate-500 mt-0.5">Point camera at the QR code on the student's screen.</p>
                            </div>
                            <button
                                type="button"
                                onClick={handleSwitchCamera}
                                className="p-2.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 shrink-0"
                                title="Switch Camera"
                            >
                                <SwitchCamera size={20} />
                            </button>
                        </div>

                        {/* Keep video mounted while on scanner screen so stream binding never races */}
                        <div className={scanLoading || scanError || cameraError ? 'hidden' : 'block'}>
                            <div className="relative w-full max-w-[280px] aspect-square mx-auto rounded-2xl overflow-hidden bg-slate-950 border-2 border-slate-300 shadow-inner">
                                <video
                                    ref={videoRef}
                                    playsInline
                                    muted
                                    autoPlay
                                    controls={false}
                                    className="w-full h-full object-cover"
                                />
                                <canvas ref={canvasRef} className="hidden" />

                                {/* Centered Small Viewfinder Guide */}
                                <div className="absolute inset-0 pointer-events-none flex items-center justify-center p-7">
                                    <div className="w-full h-full border-2 border-white/85 rounded-xl shadow-[0_0_0_9999px_rgba(15,23,42,0.42)] flex items-center justify-center">
                                        <ScanLine size={24} className="text-white/75" />
                                    </div>
                                </div>

                                {cameraStarting && (
                                    <div className="absolute inset-0 bg-slate-900/85 flex flex-col items-center justify-center text-white gap-2 p-4 text-center">
                                        <Loader2 size={26} className="animate-spin" />
                                        <span className="text-xs font-medium">Starting camera...</span>
                                    </div>
                                )}
                            </div>
                        </div>

                        {scanLoading && (
                            <div className="w-full max-w-[280px] aspect-square mx-auto rounded-2xl bg-slate-100 border border-slate-200 flex flex-col items-center justify-center p-6 text-center space-y-3">
                                <Loader2 size={36} className="animate-spin text-slate-800" />
                                <p className="text-sm font-semibold text-slate-800">Verifying QR Token...</p>
                                <p className="text-xs text-slate-500">Fetching student details securely.</p>
                            </div>
                        )}

                        {!scanLoading && scanError && (
                            <div className="w-full rounded-2xl bg-red-50 border border-red-200 flex flex-col items-center justify-center p-6 text-center space-y-4">
                                <XCircle size={38} className="text-red-600" />
                                <div className="space-y-1">
                                    <p className="text-base font-bold text-red-900">Verification Failed</p>
                                    <p className="text-sm text-red-800 leading-relaxed">{scanError}</p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => {
                                        setScanError('');
                                        startCamera();
                                    }}
                                    className="w-full py-3.5 bg-slate-900 hover:bg-black text-white font-semibold rounded-xl text-sm flex items-center justify-center gap-2"
                                >
                                    <RefreshCw size={16} />
                                    Retry Scan
                                </button>
                            </div>
                        )}

                        {!scanLoading && !scanError && cameraError && (
                            <div className="w-full rounded-2xl bg-slate-100 border border-slate-200 flex flex-col items-center justify-center p-6 text-center space-y-4">
                                <Camera size={38} className="text-slate-500" />
                                <div className="space-y-1">
                                    <p className="text-base font-bold text-slate-900">Camera Unavailable</p>
                                    <p className="text-sm text-slate-600 leading-relaxed">{cameraError}</p>
                                </div>
                                <button
                                    type="button"
                                    onClick={startCamera}
                                    className="w-full py-3.5 bg-slate-900 hover:bg-black text-white font-semibold rounded-xl text-sm flex items-center justify-center gap-2"
                                >
                                    <RefreshCw size={16} />
                                    Retry Camera
                                </button>
                            </div>
                        )}

                        <p className="text-xs text-slate-500 text-center">
                            Hold the QR code steady inside the square viewfinder.
                        </p>
                    </div>
                )}

                {/* Step 3: Verified Student Details & Allow / Reject Actions */}
                {step === 'review' && studentCard && (
                    <div className="w-full max-w-[440px] mx-auto bg-white border border-slate-200 rounded-2xl p-6 shadow-sm space-y-5">
                        <div className="flex items-start justify-between gap-3 border-b border-slate-100 pb-4">
                            <div className="min-w-0">
                                <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">Student Details</p>
                                <h2 className="text-xl font-bold text-slate-900 mt-0.5 break-words">{studentCard.studentName}</h2>
                            </div>
                            <span className={`px-2.5 py-1 rounded-md text-xs font-bold border shrink-0 ${
                                studentCard.verificationStatus === 'APPROVED'
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : studentCard.verificationStatus === 'REJECTED'
                                        ? 'bg-red-50 text-red-700 border-red-200'
                                        : studentCard.verificationStatus === 'EXPIRED'
                                            ? 'bg-slate-100 text-slate-600 border-slate-200'
                                            : 'bg-blue-50 text-blue-700 border-blue-200'
                            }`}>
                                {studentCard.verificationStatus === 'SCANNED' ? 'Awaiting Decision' : studentCard.verificationStatus}
                            </span>
                        </div>

                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3 text-sm">
                            <div className="flex justify-between items-center gap-4">
                                <span className="text-slate-500">Roll Number</span>
                                <span className="font-mono font-bold text-slate-900 text-base">{studentCard.rollNumber}</span>
                            </div>
                            {studentCard.department && (
                                <div className="flex justify-between items-center gap-4">
                                    <span className="text-slate-500">Department</span>
                                    <span className="font-medium text-slate-800 text-right">{studentCard.department}</span>
                                </div>
                            )}
                            <div className="flex justify-between items-center gap-4">
                                <span className="text-slate-500">Examination</span>
                                <span className="font-medium text-slate-800 text-right">{studentCard.examTitle}</span>
                            </div>
                            <div className="flex justify-between items-center gap-4">
                                <span className="text-slate-500">Exam Code</span>
                                <span className="font-mono font-semibold text-slate-800">{studentCard.examCode}</span>
                            </div>
                            <div className="flex justify-between items-center gap-4 pt-2 border-t border-slate-200">
                                <span className="text-slate-500">Student Client</span>
                                <span className={`inline-flex items-center gap-1.5 text-xs font-semibold ${
                                    studentCard.connectionStatus === 'CONNECTED' ? 'text-emerald-700' : 'text-amber-700'
                                }`}>
                                    {studentCard.connectionStatus === 'CONNECTED' ? <Wifi size={14} /> : <WifiOff size={14} />}
                                    {studentCard.connectionStatus === 'CONNECTED' ? 'Connected' : 'Disconnected'}
                                </span>
                            </div>
                        </div>

                        {actionError && (
                            <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-3 text-sm flex items-start gap-2">
                                <AlertTriangle size={18} className="text-red-600 shrink-0 mt-0.5" />
                                <span>{actionError}</span>
                            </div>
                        )}

                        {decisionNotice && (
                            <div className={`rounded-xl p-4 border flex items-start gap-3 text-sm font-medium ${
                                studentCard.verificationStatus === 'APPROVED'
                                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                                    : 'bg-red-50 border-red-200 text-red-900'
                            }`}>
                                {studentCard.verificationStatus === 'APPROVED'
                                    ? <CheckCircle2 size={20} className="text-emerald-600 shrink-0 mt-0.5" />
                                    : <XCircle size={20} className="text-red-600 shrink-0 mt-0.5" />}
                                <span>{decisionNotice}</span>
                            </div>
                        )}

                        {canDecide ? (
                            confirmReject ? (
                                <div className="bg-red-50 border border-red-200 rounded-xl p-4 space-y-3">
                                    <p className="text-sm font-semibold text-red-900">Confirm Rejection</p>
                                    <p className="text-xs text-red-800 leading-relaxed">
                                        Are you sure you want to reject <strong>{studentCard.studentName}</strong> ({studentCard.rollNumber})? They will not be able to start the examination unless reset by an administrator.
                                    </p>
                                    <div className="grid grid-cols-2 gap-3 pt-1">
                                        <button
                                            type="button"
                                            disabled={actionLoading !== null}
                                            onClick={() => setConfirmReject(false)}
                                            className="py-3 bg-white border border-slate-300 text-slate-700 font-semibold rounded-xl text-sm"
                                        >
                                            Cancel
                                        </button>
                                        <button
                                            type="button"
                                            disabled={actionLoading !== null}
                                            onClick={() => handleDecision('reject')}
                                            className="py-3 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-xl text-sm flex items-center justify-center gap-1.5"
                                        >
                                            {actionLoading === 'reject' ? <Loader2 size={16} className="animate-spin" /> : null}
                                            Confirm Reject
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <div className="space-y-3 pt-1">
                                    <button
                                        type="button"
                                        disabled={actionLoading !== null}
                                        onClick={() => handleDecision('approve')}
                                        className="w-full py-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl text-base flex items-center justify-center gap-2 shadow-sm disabled:opacity-60"
                                    >
                                        {actionLoading === 'approve' ? <Loader2 size={20} className="animate-spin" /> : <CheckCircle2 size={20} />}
                                        Allow / Start
                                    </button>
                                    <button
                                        type="button"
                                        disabled={actionLoading !== null}
                                        onClick={() => setConfirmReject(true)}
                                        className="w-full py-4 bg-white hover:bg-red-50 text-red-700 border border-red-300 font-bold rounded-xl text-base flex items-center justify-center gap-2 disabled:opacity-60"
                                    >
                                        <XCircle size={20} />
                                        Reject
                                    </button>
                                </div>
                            )
                        ) : null}

                        <button
                            type="button"
                            onClick={handleScanNext}
                            className="w-full py-4 bg-slate-900 hover:bg-black text-white font-semibold rounded-xl text-base flex items-center justify-center gap-2"
                        >
                            <Camera size={18} />
                            Scan Next Student
                        </button>
                    </div>
                )}
            </main>
        </div>
    );
}

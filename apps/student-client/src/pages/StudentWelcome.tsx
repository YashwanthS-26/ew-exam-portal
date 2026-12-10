import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { io, Socket } from 'socket.io-client';
import QRCode from 'qrcode';
import {
    ShieldAlert, Loader2, XCircle, CheckCircle2,
    RefreshCw, LogOut, ChevronRight, Hash, User,
    Building, FileText, Monitor, AlertTriangle, QrCode, WifiOff
} from 'lucide-react';

const RAW_SOCKET_URL = ((import.meta as any).env?.VITE_SOCKET_URL || (import.meta as any).env?.VITE_API_URL || 'https://ew-exam-portal-backend.onrender.com')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');
const RAW_API_ROOT = ((import.meta as any).env?.VITE_API_URL || 'https://ew-exam-portal-backend.onrender.com')
    .replace(/\/+$/, '')
    .replace(/\/api$/, '');
const SOCKET_URL = RAW_SOCKET_URL;
const API_BASE = `${RAW_API_ROOT}/api`;

const FORBIDDEN_LABELS: Record<string, string> = {
    chrome: 'Google Chrome',
    msedge: 'Microsoft Edge',
    firefox: 'Mozilla Firefox',
    brave: 'Brave Browser',
    opera: 'Opera Browser',
    chatgpt: 'ChatGPT',
    claude: 'Claude AI',
    gemini: 'Gemini AI',
    copilotapp: 'Microsoft Copilot',
    perplexity: 'Perplexity AI',
    poe: 'Poe AI',
    copilot: 'Microsoft Copilot',
    cursor: 'Cursor AI',
    windsurf: 'Windsurf',
    code: 'VS Code',
    discord: 'Discord',
    telegram: 'Telegram',
    whatsapp: 'WhatsApp',
    anydesk: 'AnyDesk',
    teamviewer: 'TeamViewer',
    teamviewer_service: 'TeamViewer Service',
};

type Screen = 'scan' | 'blocked' | 'scan_error' | 'code' | 'instructions' | 'details' | 'qr_waiting' | 'joining' | 'version_error';

type QrVerificationStatus = 'PENDING' | 'SCANNED' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

interface ExamInfo {
    id: string;
    title: string;
    exam_code: string;
    duration_minutes: number;
    qr_verification_enabled?: boolean;
}

interface QrSessionState {
    attemptId: string;
    verificationId: string;
    verificationStatus: QrVerificationStatus;
    qrToken: string | null;
    subscribeSig: string;
    qrDataUrl: string | null;
    examEnded?: boolean;
}

export default function StudentWelcome() {
    const navigate = useNavigate();
    const isElectron = typeof window !== 'undefined' && !!(window as any).electronAPI;

    const [screen, setScreen] = useState<Screen>(isElectron ? 'scan' : 'code');
    const [blockedApps, setBlockedApps] = useState<string[]>([]);
    const [scanning, setScanning] = useState(false);
    const [clientAppVersion, setClientAppVersion] = useState<string>('1.35');
    const [versionDetails, setVersionDetails] = useState({
        requiredVersion: '1.35',
        installedVersion: '1.35',
    });

    // Step 1: exam code
    const [examCode, setExamCode] = useState('');
    const [examInfo, setExamInfo] = useState<ExamInfo | null>(null);

    // Step 2: student details
    const [name, setName] = useState('');
    const [registerNumber, setRegisterNumber] = useState('');
    const [department, setDepartment] = useState('');

    const [error, setError] = useState('');
    const [online, setOnline] = useState(navigator.onLine);
    const [qrState, setQrState] = useState<QrSessionState | null>(null);
    const [qrSocketConnected, setQrSocketConnected] = useState(true);
    const [startingVerifiedExam, setStartingVerifiedExam] = useState(false);
    const qrSocketRef = useRef<Socket | null>(null);

    useEffect(() => {
        const up = () => setOnline(true);
        const down = () => setOnline(false);
        window.addEventListener('online', up);
        window.addEventListener('offline', down);
        return () => { window.removeEventListener('online', up); window.removeEventListener('offline', down); };
    }, []);

    useEffect(() => {
        if (isElectron) {
            runScan();
            if ((window as any).electronAPI?.getAppVersion) {
                (window as any).electronAPI.getAppVersion().then((ver: string) => {
                    if (ver) setClientAppVersion(ver);
                }).catch(() => {});
            } else if ((window as any).electronAPI?.appVersion) {
                setClientAppVersion((window as any).electronAPI.appVersion);
            }
        }
    }, [isElectron]);

    const runScan = useCallback(async () => {
        setScanning(true);
        setBlockedApps([]);
        setError('');
        try {
            const result = await (window as any).electronAPI.scanProcesses();
            if (!result.success) {
                setError('Security scan failed. Please contact your invigilator.');
                setScreen('scan_error');
                setScanning(false);
                return;
            }
            const blocked: string[] = result.blocked || [];
            setBlockedApps(blocked);
            if (blocked.length > 0) {
                setScreen('blocked');
            } else {
                setScreen('code');
            }
        } catch {
            setError('Security scan crashed. Please restart the app.');
            setScreen('scan_error');
        }
        setScanning(false);
    }, []);

    const handleQuit = () => {
        if (isElectron) { (window as any).electronAPI.quitApp(); }
    };

    const handleCodeSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');
        const code = examCode.toUpperCase().trim();
        if (!code) { setError('Please enter an exam code.'); return; }

        setScreen('joining');
        try {
            const res = await fetch(`${API_BASE}/exams/validate/${code}`);
            const data = await res.json();
            if (!res.ok) {
                setError(data.error || 'Invalid exam code.');
                setScreen('code');
                return;
            }
            setExamInfo(data);
            setScreen('instructions');
        } catch {
            setError('Cannot connect to server. Make sure you have internet access.');
            setScreen('code');
        }
    };

    const executeJoinExam = useCallback(async () => {
        setScreen('joining');
        try {
            const res = await fetch(`${API_BASE}/exams/join`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    exam_code: examCode.toUpperCase().trim(),
                    student_name: name.trim(),
                    roll_number: registerNumber.trim(),
                    department: department.trim(),
                    app_version: clientAppVersion,
                }),
            });
            const data = await res.json();
            if (!res.ok) {
                if (data.error === 'Application Update Required' || data.required_version) {
                    setVersionDetails({
                        requiredVersion: data.required_version || '1.35',
                        installedVersion: data.installed_version || clientAppVersion || 'Unknown',
                    });
                    setScreen('version_error');
                    return;
                }
                setError(data.error || 'Failed to join exam.');
                setScreen(qrState ? 'qr_waiting' : 'details');
                return;
            }
            sessionStorage.setItem('examSession', JSON.stringify({
                attemptId: data.attemptId,
                exam: data.exam,
                questions: data.questions,
                remaining_seconds: data.remaining_seconds !== undefined ? data.remaining_seconds : (data.exam.duration_minutes * 60),
                last_question_index: typeof data.last_question_index === 'number' ? data.last_question_index : 0,
                delivered_notifications: Array.isArray(data.delivered_notifications) ? data.delivered_notifications : [],
                studentName: name.trim(),
                rollNumber: registerNumber.trim(),
                department: department.trim(),
                appVersion: clientAppVersion,
                existingAnswers: data.existingAnswers || data.answers || {},
            }));
            navigate('/exam');
        } catch {
            setError('Cannot connect to server.');
            setScreen(qrState ? 'qr_waiting' : 'details');
        }
    }, [examCode, name, registerNumber, department, clientAppVersion, navigate, qrState]);

    const handleDetailsSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        setError('');
        if (!name.trim() || !registerNumber.trim() || !department.trim()) {
            setError('Please fill in all fields.');
            return;
        }
        if (!/^[a-zA-Z0-9]+$/.test(registerNumber.trim())) {
            setError('Register Number must be alphanumeric.');
            return;
        }

        if (!examInfo?.qr_verification_enabled) {
            await executeJoinExam();
            return;
        }

        setScreen('joining');
        try {
            const res = await fetch(`${API_BASE}/exams/qr-request`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    exam_code: examCode.toUpperCase().trim(),
                    student_name: name.trim(),
                    roll_number: registerNumber.trim(),
                    department: department.trim(),
                    app_version: clientAppVersion,
                }),
            });
            const data = await res.json();
            if (!res.ok) {
                if (data.error === 'Application Update Required' || data.required_version) {
                    setVersionDetails({
                        requiredVersion: data.required_version || '1.35',
                        installedVersion: data.installed_version || clientAppVersion || 'Unknown',
                    });
                    setScreen('version_error');
                    return;
                }
                setError(data.error || 'Failed to request QR verification.');
                setScreen('details');
                return;
            }

            if (!data.qrRequired || data.alreadyStarted) {
                await executeJoinExam();
                return;
            }

            let qrDataUrl: string | null = null;
            if (data.qrToken) {
                qrDataUrl = await QRCode.toDataURL(data.qrToken, {
                    width: 240,
                    margin: 1,
                    color: { dark: '#0f172a', light: '#ffffff' },
                });
            }

            setQrState({
                attemptId: data.attemptId,
                verificationId: data.verificationId,
                verificationStatus: data.verificationStatus || 'PENDING',
                qrToken: data.qrToken || null,
                subscribeSig: data.subscribeSig,
                qrDataUrl,
                examEnded: false,
            });
            setScreen('qr_waiting');
        } catch {
            setError('Cannot connect to server.');
            setScreen('details');
        }
    };

    const handleStartVerifiedExam = async () => {
        if (!qrState || qrState.verificationStatus !== 'APPROVED' || qrState.examEnded || startingVerifiedExam) return;
        setStartingVerifiedExam(true);
        setError('');
        try {
            await executeJoinExam();
        } finally {
            setStartingVerifiedExam(false);
        }
    };

    // Socket.IO targeted subscription for QR verification waiting screen + low-frequency disconnected fallback
    useEffect(() => {
        if (screen !== 'qr_waiting' || !qrState?.attemptId || !qrState?.verificationId || !examInfo?.id) {
            return;
        }

        const socket = io(SOCKET_URL, { transports: ['polling', 'websocket'] });
        qrSocketRef.current = socket;

        const subscribePayload = {
            attemptId: qrState.attemptId,
            examId: examInfo.id,
            verificationId: qrState.verificationId,
            subscribeSig: qrState.subscribeSig,
        };

        const onConnect = () => {
            setQrSocketConnected(true);
            socket.emit('qr:subscribe', subscribePayload);
        };

        const onDisconnect = () => {
            setQrSocketConnected(false);
        };

        const onQrStatus = async (payload: { status: QrVerificationStatus; qrToken?: string | null }) => {
            if (!payload?.status) return;
            if (payload.qrToken) {
                try {
                    const regeneratedUrl = await QRCode.toDataURL(payload.qrToken, {
                        width: 240,
                        margin: 1,
                        color: { dark: '#0f172a', light: '#ffffff' },
                    });
                    setQrState(prev => prev ? {
                        ...prev,
                        verificationStatus: payload.status,
                        qrToken: payload.qrToken || null,
                        qrDataUrl: regeneratedUrl,
                    } : prev);
                    return;
                } catch {
                    // Fallback to updating status cleanly
                }
            }
            setQrState(prev => prev ? { ...prev, verificationStatus: payload.status } : prev);
        };

        const onExamEnded = () => {
            setQrState(prev => prev ? { ...prev, examEnded: true } : prev);
        };

        socket.on('connect', onConnect);
        socket.on('disconnect', onDisconnect);
        socket.on('connect_error', onDisconnect);
        socket.on('qr:status', onQrStatus);
        socket.on('qr:exam_ended', onExamEnded);

        if (socket.connected) {
            onConnect();
        }

        return () => {
            socket.off('connect', onConnect);
            socket.off('disconnect', onDisconnect);
            socket.off('connect_error', onDisconnect);
            socket.off('qr:status', onQrStatus);
            socket.off('qr:exam_ended', onExamEnded);
            socket.disconnect();
            qrSocketRef.current = null;
        };
    }, [screen, qrState?.attemptId, qrState?.verificationId, qrState?.subscribeSig, examInfo?.id]);

    // Low-frequency exponential backoff fallback ONLY when Socket.IO is disconnected and not terminal
    useEffect(() => {
        if (
            screen !== 'qr_waiting' ||
            qrSocketConnected ||
            !qrState?.attemptId ||
            !qrState?.verificationId ||
            qrState.examEnded ||
            qrState.verificationStatus === 'APPROVED' ||
            qrState.verificationStatus === 'REJECTED'
        ) {
            return;
        }

        let cancelled = false;
        let delayMs = 8000;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const checkFallback = async () => {
            if (cancelled) return;
            try {
                const url = `${API_BASE}/exams/qr-status/${encodeURIComponent(qrState.attemptId)}?verificationId=${encodeURIComponent(qrState.verificationId)}&sig=${encodeURIComponent(qrState.subscribeSig)}`;
                const res = await fetch(url);
                if (res.ok) {
                    const data = await res.json();
                    if (!cancelled) {
                        if (data.examStatus === 'ENDED') {
                            setQrState(prev => prev ? { ...prev, examEnded: true } : prev);
                            return;
                        }
                        if (data.status) {
                            setQrState(prev => prev ? { ...prev, verificationStatus: data.status } : prev);
                        }
                    }
                }
            } catch {
                // Keep quiet backoff while disconnected
            }
            if (!cancelled) {
                delayMs = Math.min(Math.round(delayMs * 1.5), 30000);
                timerId = setTimeout(checkFallback, delayMs);
            }
        };

        timerId = setTimeout(checkFallback, delayMs);
        return () => {
            cancelled = true;
            if (timerId) clearTimeout(timerId);
        };
    }, [screen, qrSocketConnected, qrState?.attemptId, qrState?.verificationId, qrState?.subscribeSig, qrState?.verificationStatus, qrState?.examEnded]);

    // ─── Render Helpers ───────────────────────────────────────────────

    const TopBar = () => (
        <header className="fixed top-0 left-0 right-0 h-14 bg-white border-b border-slate-200 px-6 flex items-center justify-between z-50">
            <div className="flex items-center gap-3">
                <img src="./app-logo.png" alt="EW SHIKEN Logo" className="h-[44px] w-auto object-contain scale-110 origin-left" />
            </div>
            {isElectron && (
                <button
                    onClick={handleQuit}
                    className="flex items-center gap-2 px-4 py-1.5 text-sm font-semibold text-slate-600 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors border border-transparent hover:border-red-200"
                >
                    <LogOut size={16} /> Quit
                </button>
            )}
        </header>
    );

    const ChecklistRow = ({ label, checking, blocked }: { label: string; checking: boolean; blocked: boolean }) => (
        <div className={`flex items-center gap-3 p-3 mb-2 rounded-xl border ${blocked ? 'bg-red-50 border-red-200' : 'bg-slate-50 border-slate-200'}`}>
            <div className="shrink-0">
                {checking ? <Loader2 className="animate-spin text-blue-500" size={18} /> : 
                 blocked ? <XCircle className="text-red-500" size={18} /> : 
                 <CheckCircle2 className="text-emerald-500" size={18} />}
            </div>
            <span className={`flex-1 text-sm ${blocked ? 'text-red-800 font-medium' : 'text-slate-600'}`}>{label}</span>
            {blocked && (
                <span className="text-[10px] font-bold tracking-wider text-red-600 bg-red-100 px-2 py-0.5 rounded-md uppercase">Running</span>
            )}
        </div>
    );

    const StatusIndicator = ({ ok, label }: { ok: boolean; label: string }) => (
        <div className="flex items-center gap-2">
            <div className={`w-2 h-2 rounded-full ${ok ? 'bg-emerald-500' : 'bg-red-500'}`} />
            <span className="text-xs text-slate-500 font-medium">{label}</span>
        </div>
    );

    // ─── SCREENS ──────────────────────────────────────────────────────

    let content = null;

    if (screen === 'scan') {
        content = (
            <div className="w-[440px] max-w-full bg-white border border-slate-200 rounded-2xl shadow-sm p-8 flex flex-col">
                <div className="mx-auto w-12 h-12 bg-blue-50 rounded-xl flex items-center justify-center mb-6">
                    <Monitor className="text-blue-600" size={24} />
                </div>
                <h1 className="text-2xl font-bold text-slate-900 text-center mb-1">System Check</h1>
                <p className="text-slate-500 text-sm text-center mb-8">Verifying secure environment...</p>
                <div className="flex flex-col max-h-[300px] overflow-y-auto pr-2 custom-scrollbar">
                    {Object.entries(FORBIDDEN_LABELS).map(([key, label]) => (
                        <ChecklistRow key={key} label={label} checking={scanning} blocked={blockedApps.includes(key)} />
                    ))}
                </div>
            </div>
        );
    } else if (screen === 'blocked') {
        content = (
            <div className="w-[440px] max-w-full bg-white border border-red-200 rounded-2xl shadow-sm p-8 flex flex-col">
                <div className="mx-auto w-12 h-12 bg-red-50 rounded-xl flex items-center justify-center mb-6">
                    <ShieldAlert className="text-red-600" size={24} />
                </div>
                <h1 className="text-2xl font-bold text-slate-900 text-center mb-1">Action Required</h1>
                <p className="text-slate-500 text-sm text-center mb-6">Close the following applications to continue.</p>
                
                <div className="flex flex-col max-h-[250px] overflow-y-auto pr-2 custom-scrollbar mb-6">
                    {Object.entries(FORBIDDEN_LABELS).map(([key, label]) => (
                        <ChecklistRow key={key} label={label} checking={false} blocked={blockedApps.includes(key)} />
                    ))}
                </div>
                
                <div className="flex gap-3 mt-auto">
                    {isElectron && (
                        <button onClick={handleQuit} className="flex-1 py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold text-sm transition-colors">
                            Quit
                        </button>
                    )}
                    <button onClick={runScan} disabled={scanning} className="flex-[2] py-3 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-2 disabled:opacity-50">
                        {scanning ? <Loader2 size={18} className="animate-spin" /> : <RefreshCw size={18} />}
                        {scanning ? 'Scanning...' : 'Re-scan System'}
                    </button>
                </div>
            </div>
        );
    } else if (screen === 'scan_error') {
        content = (
            <div className="w-[440px] max-w-full bg-white border border-red-200 rounded-2xl shadow-sm p-8 text-center">
                <div className="mx-auto w-12 h-12 bg-red-50 rounded-xl flex items-center justify-center mb-6">
                    <XCircle className="text-red-600" size={24} />
                </div>
                <h1 className="text-xl font-bold text-slate-900 mb-2">Security Check Failed</h1>
                <p className="text-slate-600 text-sm mb-8">{error}</p>
                <div className="flex gap-3">
                    {isElectron && (
                        <button onClick={handleQuit} className="flex-1 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold text-sm transition-colors">Quit</button>
                    )}
                    <button onClick={runScan} className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-semibold text-sm transition-colors">Try Again</button>
                </div>
            </div>
        );
    } else if (screen === 'version_error') {
        content = (
            <div className="w-[480px] max-w-full bg-white border border-red-200 rounded-2xl shadow-sm p-8 text-center flex flex-col">
                <div className="mx-auto w-12 h-12 bg-red-50 rounded-xl flex items-center justify-center mb-6">
                    <ShieldAlert className="text-red-600" size={24} />
                </div>
                <h1 className="text-2xl font-bold text-slate-900 mb-2">Application Update Required</h1>
                <p className="text-slate-600 text-sm mb-6">
                    Your application version is outdated or not supported for this examination.
                </p>
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 mb-6 text-left text-xs text-slate-700 space-y-2 font-mono">
                    <div className="flex justify-between items-center">
                        <span className="text-slate-500 font-sans">Required Version:</span>
                        <span className="font-bold text-emerald-700">v{versionDetails.requiredVersion}</span>
                    </div>
                    <div className="flex justify-between items-center">
                        <span className="text-slate-500 font-sans">Installed Version:</span>
                        <span className="font-bold text-red-600">v{versionDetails.installedVersion}</span>
                    </div>
                </div>
                <p className="text-xs text-slate-500 mb-8">
                    Please contact your examination administrator to get the latest application setup.
                </p>
                {isElectron ? (
                    <button
                        onClick={handleQuit}
                        className="w-full py-3.5 bg-red-600 hover:bg-red-700 text-white rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-2"
                    >
                        <LogOut size={16} />
                        Quit Application
                    </button>
                ) : (
                    <button
                        onClick={() => { setExamInfo(null); setScreen('code'); setError(''); }}
                        className="w-full py-3.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold text-sm transition-colors"
                    >
                        Return to Exam Code
                    </button>
                )}
            </div>
        );
    } else if (screen === 'joining') {
        content = (
            <div className="text-center flex flex-col items-center">
                <Loader2 className="animate-spin text-blue-600 mb-6" size={48} strokeWidth={2} />
                <h2 className="text-2xl font-bold text-slate-900 mb-2">
                    {examInfo ? 'Joining Examination...' : 'Verifying Exam Code...'}
                </h2>
                <p className="text-slate-500">Please wait securely.</p>
                {isElectron && (
                    <button onClick={handleQuit} className="mt-8 px-6 py-2 bg-slate-200 text-slate-700 rounded-lg hover:bg-slate-300 font-semibold text-sm transition-colors">
                        Cancel & Quit
                    </button>
                )}
            </div>
        );
    } else if (screen === 'code') {
        content = (
            <div className="w-[440px] max-w-full bg-white border border-slate-200 rounded-2xl shadow-sm p-8">
                <h1 className="text-2xl font-bold text-slate-900 mb-1">Enter Exam Code</h1>
                <p className="text-slate-500 text-sm mb-8">Provided by your invigilator.</p>

                {error && (
                    <div className="flex items-center gap-3 bg-red-50 border border-red-200 p-3 rounded-xl mb-6">
                        <XCircle className="text-red-600 shrink-0" size={18} />
                        <p className="text-red-800 text-sm font-medium">{error}</p>
                    </div>
                )}

                <form onSubmit={handleCodeSubmit} className="flex flex-col gap-6">
                    <div>
                        <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">Exam Code</label>
                        <input
                            type="text"
                            value={examCode}
                            onChange={e => setExamCode(e.target.value.toUpperCase())}
                            placeholder="e.g. MATH01"
                            required
                            autoFocus
                            className="w-full bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 text-slate-900 text-lg font-bold text-center uppercase tracking-widest focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all placeholder:text-slate-300"
                        />
                    </div>
                    
                    <button type="submit" className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-3.5 rounded-xl transition-colors flex items-center justify-center gap-2">
                        Verify Code <ChevronRight size={18} />
                    </button>
                </form>

                <div className="mt-8 pt-6 border-t border-slate-100 flex items-center justify-between">
                    <StatusIndicator ok={online} label="Network" />
                    {isElectron && <StatusIndicator ok={blockedApps.length === 0} label="Security" />}
                </div>
            </div>
        );
    } else if (screen === 'instructions') {
        content = (
            <div className="w-[440px] max-w-full bg-white border border-slate-200 rounded-2xl shadow-sm p-8">
                {examInfo && (
                    <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 mb-6 flex items-start gap-4">
                        <div className="bg-blue-100 text-blue-600 p-2 rounded-lg mt-0.5"><FileText size={20} /></div>
                        <div className="flex-1">
                            <h3 className="font-bold text-blue-900">{examInfo.title}</h3>
                            <p className="text-blue-700/70 text-sm mt-0.5">Code: {examInfo.exam_code} · {examInfo.duration_minutes} min</p>
                        </div>
                    </div>
                )}
                <h1 className="text-2xl font-bold text-slate-900 mb-4">Exam Instructions</h1>
                
                <ul className="text-slate-600 text-sm space-y-4 mb-8">
                    <li className="flex gap-3 items-start"><CheckCircle2 className="text-emerald-500 shrink-0 mt-0.5" size={16} /> <span>Total duration is <strong>{examInfo?.duration_minutes} minutes</strong>. The timer will start once you join.</span></li>
                    <li className="flex gap-3 items-start"><ShieldAlert className="text-red-500 shrink-0 mt-0.5" size={16} /> <span>Do not switch tabs, open other applications, or attempt to use external monitors.</span></li>
                    <li className="flex gap-3 items-start"><Monitor className="text-red-500 shrink-0 mt-0.5" size={16} /> <span>Your screen, keyboard, and mouse activity are being strictly monitored.</span></li>
                    <li className="flex gap-3 items-start"><AlertTriangle className="text-amber-500 shrink-0 mt-0.5" size={16} /> <span>Any violation will be logged and may result in immediate termination of the exam.</span></li>
                </ul>

                <button onClick={() => setScreen('details')} className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-3.5 rounded-xl transition-colors flex items-center justify-center gap-2">
                    Continue <ChevronRight size={18} />
                </button>
                <button onClick={() => { setExamInfo(null); setScreen('code'); }} className="w-full mt-3 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold py-3 rounded-xl transition-colors text-sm">
                    Back to Code
                </button>
            </div>
        );
    } else if (screen === 'details') {
        content = (
            <div className="w-[440px] max-w-full bg-white border border-slate-200 rounded-2xl shadow-sm p-8">
                {examInfo && (
                    <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 mb-8 flex items-start gap-4">
                        <div className="bg-blue-100 text-blue-600 p-2 rounded-lg mt-0.5"><FileText size={20} /></div>
                        <div className="flex-1">
                            <h3 className="font-bold text-blue-900">{examInfo.title}</h3>
                            <p className="text-blue-700/70 text-sm mt-0.5">Code: {examInfo.exam_code} · {examInfo.duration_minutes} min</p>
                        </div>
                        <button onClick={() => { setExamInfo(null); setScreen('code'); setError(''); }} className="text-blue-400 hover:text-blue-700 p-1">
                            <XCircle size={18} />
                        </button>
                    </div>
                )}

                <h1 className="text-2xl font-bold text-slate-900 mb-1">Student Details</h1>
                <p className="text-slate-500 text-sm mb-6">Confirm your identity before starting.</p>

                {error && (
                    <div className="flex items-center gap-3 bg-red-50 border border-red-200 p-3 rounded-xl mb-6">
                        <XCircle className="text-red-600 shrink-0" size={18} />
                        <p className="text-red-800 text-sm font-medium">{error}</p>
                    </div>
                )}

                <form onSubmit={handleDetailsSubmit} className="flex flex-col gap-5">
                    <div>
                        <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">Full Name</label>
                        <div className="relative">
                            <User className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
                            <input
                                type="text" value={name} onChange={e => setName(e.target.value)}
                                placeholder="Your Name" required
                                className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-11 pr-4 py-3 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all placeholder:text-slate-400 font-medium"
                            />
                        </div>
                    </div>
                    
                    <div>
                        <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">Register Number</label>
                        <div className="relative">
                            <Hash className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
                            <input
                                type="text" value={registerNumber} onChange={e => setRegisterNumber(e.target.value.toUpperCase())}
                                placeholder="e.g. 21CS001" required
                                className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-11 pr-4 py-3 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all placeholder:text-slate-400 font-bold tracking-wide"
                            />
                        </div>
                    </div>
                    
                    <div>
                        <label className="block text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">Department</label>
                        <div className="relative">
                            <Building className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
                            <input
                                type="text" value={department} onChange={e => setDepartment(e.target.value)}
                                placeholder="e.g. Computer Science" required
                                className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-11 pr-4 py-3 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all placeholder:text-slate-400 font-medium"
                            />
                        </div>
                    </div>
                    
                    <button type="submit" className="w-full bg-blue-600 hover:bg-blue-700 text-white font-semibold py-3.5 rounded-xl transition-colors flex items-center justify-center gap-2 mt-2">
                        {examInfo?.qr_verification_enabled ? 'Continue to QR Verification' : 'Start Examination'} <ChevronRight size={18} />
                    </button>
                </form>
            </div>
        );
    } else if (screen === 'qr_waiting' && qrState) {
        const isDisconnected = !online || !qrSocketConnected;
        const st = qrState.verificationStatus;

        let statusText = 'Waiting for verification';
        let statusTone = 'bg-slate-100 text-slate-700 border-slate-200';
        if (qrState.examEnded) {
            statusText = 'Exam no longer available';
            statusTone = 'bg-red-50 text-red-700 border-red-200';
        } else if (st === 'APPROVED') {
            statusText = 'Approved – you may start the examination';
            statusTone = 'bg-emerald-50 text-emerald-700 border-emerald-200';
        } else if (st === 'REJECTED') {
            statusText = 'Rejected – contact your invigilator';
            statusTone = 'bg-red-50 text-red-700 border-red-200';
        } else if (st === 'EXPIRED') {
            statusText = 'Verification expired – request assistance';
            statusTone = 'bg-amber-50 text-amber-800 border-amber-200';
        } else if (isDisconnected) {
            statusText = 'Connection lost – reconnecting';
            statusTone = 'bg-amber-50 text-amber-800 border-amber-200';
        } else if (st === 'SCANNED') {
            statusText = 'QR code scanned – awaiting invigilator action';
            statusTone = 'bg-blue-50 text-blue-700 border-blue-200';
        }

        const canStartExam = st === 'APPROVED' && !qrState.examEnded && !startingVerifiedExam;

        content = (
            <div className="w-[460px] max-w-full bg-white border border-slate-200 rounded-2xl shadow-sm p-8 flex flex-col items-center text-center">
                <div className="w-11 h-11 bg-slate-100 rounded-xl flex items-center justify-center mb-4 text-slate-700">
                    <QrCode size={22} />
                </div>
                <h1 className="text-xl font-bold text-slate-900 mb-1">Waiting for Invigilator Verification</h1>
                <p className="text-slate-500 text-xs mb-6 leading-relaxed">
                    Please show this QR code to your examination invigilator. You can start your examination after your identity is approved.
                </p>

                {error && (
                    <div className="w-full flex items-center gap-2.5 bg-red-50 border border-red-200 p-3 rounded-xl mb-5 text-left">
                        <XCircle className="text-red-600 shrink-0" size={18} />
                        <p className="text-red-800 text-xs font-medium">{error}</p>
                    </div>
                )}

                {/* QR Frame or Terminal Decision Badge */}
                {!qrState.examEnded && (st === 'PENDING' || st === 'SCANNED') && qrState.qrDataUrl ? (
                    <div className="p-3 bg-white border-2 border-slate-200 rounded-2xl shadow-xs mb-5">
                        <img
                            src={qrState.qrDataUrl}
                            alt="Student Verification QR Code"
                            className="w-48 h-48 object-contain"
                        />
                    </div>
                ) : (
                    <div className={`w-48 h-48 rounded-2xl border flex flex-col items-center justify-center p-4 mb-5 ${
                        st === 'APPROVED' && !qrState.examEnded
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                            : 'bg-red-50 border-red-200 text-red-700'
                    }`}>
                        {st === 'APPROVED' && !qrState.examEnded ? (
                            <>
                                <CheckCircle2 size={44} className="mb-2 text-emerald-600" />
                                <span className="text-sm font-bold">Identity Approved</span>
                            </>
                        ) : (
                            <>
                                <XCircle size={44} className="mb-2 text-red-600" />
                                <span className="text-sm font-bold">
                                    {qrState.examEnded ? 'Exam Ended' : st === 'REJECTED' ? 'Entry Rejected' : 'QR Expired'}
                                </span>
                            </>
                        )}
                    </div>
                )}

                {/* Student & Exam Metadata */}
                <div className="w-full bg-slate-50 border border-slate-200 rounded-xl p-4 mb-4 text-left text-xs space-y-2">
                    <div className="flex justify-between gap-3">
                        <span className="text-slate-500">Student Name</span>
                        <span className="font-semibold text-slate-900 text-right">{name.trim()}</span>
                    </div>
                    <div className="flex justify-between gap-3">
                        <span className="text-slate-500">Roll Number</span>
                        <span className="font-mono font-bold text-slate-900">{registerNumber.trim()}</span>
                    </div>
                    <div className="flex justify-between gap-3">
                        <span className="text-slate-500">Exam</span>
                        <span className="font-semibold text-slate-800 text-right">{examInfo?.title}</span>
                    </div>
                    <div className="flex justify-between gap-3">
                        <span className="text-slate-500">Exam Code</span>
                        <span className="font-mono font-semibold text-slate-800">{examInfo?.exam_code}</span>
                    </div>
                </div>

                {/* Live Status Pill */}
                <div className={`w-full px-3.5 py-2.5 rounded-xl border text-xs font-semibold mb-5 flex items-center justify-center gap-2 ${statusTone}`}>
                    {isDisconnected && !qrState.examEnded && st !== 'APPROVED' && st !== 'REJECTED' ? <WifiOff size={14} /> : null}
                    <span>Status: {statusText}</span>
                </div>

                <button
                    type="button"
                    disabled={!canStartExam}
                    onClick={handleStartVerifiedExam}
                    className={`w-full py-3.5 rounded-xl font-semibold text-sm transition-colors flex items-center justify-center gap-2 ${
                        canStartExam
                            ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-sm cursor-pointer'
                            : 'bg-slate-200 text-slate-500 cursor-not-allowed'
                    }`}
                >
                    {startingVerifiedExam ? <Loader2 size={18} className="animate-spin" /> : null}
                    {startingVerifiedExam ? 'Starting Exam...' : 'Start Exam'}
                    {!startingVerifiedExam && <ChevronRight size={18} />}
                </button>

                <button
                    type="button"
                    onClick={() => {
                        setQrState(null);
                        setError('');
                        setScreen('details');
                    }}
                    className="w-full mt-3 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl font-semibold text-xs transition-colors"
                >
                    Back to Details
                </button>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-slate-50 font-sans text-slate-900 flex flex-col selection:bg-blue-200">
            <TopBar />
            <main className="flex-1 flex flex-col items-center justify-center p-6 pt-20 w-full">
                {content}
            </main>
        </div>
    );
}

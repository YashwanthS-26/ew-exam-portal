import React, { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import api from '../lib/api';
import {
    QrCode,
    Copy,
    Check,
    RefreshCw,
    ShieldOff,
    ExternalLink,
    ShieldCheck,
    AlertTriangle,
    KeyRound,
} from 'lucide-react';

interface ExamSummary {
    id: string;
    title: string;
    exam_code: string;
    status: 'DRAFT' | 'PUBLISHED' | 'ACTIVE' | 'ENDED';
    qr_verification_enabled?: boolean;
}

interface LinkInfo {
    hasActiveLink: boolean;
    token: string | null;
    createdAt?: string;
    loading?: boolean;
}

export default function InvigilatorAccess() {
    const [links, setLinks] = useState<Record<string, LinkInfo>>({});
    const [copiedId, setCopiedId] = useState<string | null>(null);

    const { data: exams, isLoading } = useQuery({
        queryKey: ['exams'],
        queryFn: async () => {
            const { data } = await api.get('/exams');
            return data as ExamSummary[];
        },
        refetchInterval: 20000,
    });

    const qrExams = (exams || []).filter(e => e.qr_verification_enabled);
    const otherExams = (exams || []).filter(e => !e.qr_verification_enabled);

    const fetchLink = async (examId: string, create = false) => {
        setLinks(prev => ({ ...prev, [examId]: { ...(prev[examId] || { hasActiveLink: false, token: null }), loading: true } }));
        try {
            const { data } = await api.get(`/exams/${examId}/invigilator-link${create ? '?create=1' : ''}`);
            setLinks(prev => ({
                ...prev,
                [examId]: {
                    hasActiveLink: Boolean(data.hasActiveLink),
                    token: data.token || null,
                    createdAt: data.createdAt,
                    loading: false,
                },
            }));
        } catch (err: any) {
            setLinks(prev => ({ ...prev, [examId]: { hasActiveLink: false, token: null, loading: false } }));
            if (create) toast.error(err.response?.data?.error || 'Failed to load invigilator link');
        }
    };

    useEffect(() => {
        if (!qrExams.length) return;
        qrExams.forEach(e => {
            if (!links[e.id]) {
                fetchLink(e.id, false);
            }
        });
    }, [exams]);

    const handleRotate = async (examId: string) => {
        if (links[examId]?.hasActiveLink && !window.confirm('Generate a new invigilator link? Any previously shared link for this exam will stop working immediately.')) {
            return;
        }
        setLinks(prev => ({ ...prev, [examId]: { ...(prev[examId] || { hasActiveLink: false, token: null }), loading: true } }));
        try {
            const { data } = await api.post(`/exams/${examId}/invigilator-link/rotate`);
            setLinks(prev => ({
                ...prev,
                [examId]: {
                    hasActiveLink: Boolean(data.hasActiveLink),
                    token: data.token || null,
                    createdAt: data.createdAt,
                    loading: false,
                },
            }));
            toast.success('New invigilator access link generated!');
        } catch (err: any) {
            setLinks(prev => ({ ...prev, [examId]: { ...(prev[examId] || { hasActiveLink: false, token: null }), loading: false } }));
            toast.error(err.response?.data?.error || 'Failed to generate link');
        }
    };

    const handleRevoke = async (examId: string) => {
        if (!window.confirm('Revoke the invigilator access link for this exam? Invigilators using this link will lose access immediately.')) {
            return;
        }
        setLinks(prev => ({ ...prev, [examId]: { ...(prev[examId] || { hasActiveLink: false, token: null }), loading: true } }));
        try {
            await api.post(`/exams/${examId}/invigilator-link/revoke`);
            setLinks(prev => ({
                ...prev,
                [examId]: { hasActiveLink: false, token: null, loading: false },
            }));
            toast.success('Invigilator link revoked.');
        } catch (err: any) {
            setLinks(prev => ({ ...prev, [examId]: { ...(prev[examId] || { hasActiveLink: false, token: null }), loading: false } }));
            toast.error(err.response?.data?.error || 'Failed to revoke link');
        }
    };

    const buildPortalUrl = (token: string) => `${window.location.origin}/invigilator?token=${encodeURIComponent(token)}`;

    const handleCopy = async (examId: string, token: string) => {
        const url = buildPortalUrl(token);
        try {
            await navigator.clipboard.writeText(url);
            setCopiedId(examId);
            toast.success('Invigilator Portal link copied!');
            setTimeout(() => setCopiedId(null), 2000);
        } catch {
            toast.error('Copy failed. Please copy the link manually.');
        }
    };

    return (
        <div className="flex-1 overflow-y-auto p-6 md:p-8">
            <div className="w-full max-w-5xl mx-auto space-y-6">
                <div>
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-lg bg-slate-900 text-white flex items-center justify-center">
                            <QrCode size={20} />
                        </div>
                        <div>
                            <h1 className="text-2xl font-bold text-slate-900">Invigilator Portal Access</h1>
                            <p className="text-sm text-slate-500 mt-0.5">
                                Generate and share secure, revocable Invigilator Portal links for hall QR verification. No admin login is exposed.
                            </p>
                        </div>
                    </div>
                </div>

                {/* Security notice */}
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-3 text-xs text-amber-900">
                    <AlertTriangle size={18} className="text-amber-600 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                        <p className="font-semibold">Invigilator Access Security Guidelines</p>
                        <p className="text-amber-800 leading-relaxed">
                            Each link carries a dedicated bearer token scoped strictly to that examination. Share it only with authorized invigilators on mobile/tablet devices with HTTPS camera access. Rotating or revoking a link immediately invalidates the old link.
                        </p>
                    </div>
                </div>

                {/* QR-enabled exams */}
                <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
                    <div className="px-6 py-4 border-b border-slate-100 bg-slate-50 flex items-center justify-between">
                        <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider flex items-center gap-2">
                            <ShieldCheck size={16} className="text-emerald-600" />
                            Examinations with QR Verification Enabled ({qrExams.length})
                        </h2>
                    </div>

                    {isLoading ? (
                        <div className="p-10 text-center text-sm text-slate-500">Loading examinations...</div>
                    ) : qrExams.length === 0 ? (
                        <div className="p-12 text-center space-y-2">
                            <QrCode size={40} className="mx-auto text-slate-300 stroke-1" />
                            <p className="text-sm font-medium text-slate-700">No examinations currently have QR Code Verification enabled.</p>
                            <p className="text-xs text-slate-500">
                                Enable the <strong>QR Code Verification</strong> toggle when creating or editing an exam to generate an invigilator link.
                            </p>
                        </div>
                    ) : (
                        <div className="divide-y divide-slate-100">
                            {qrExams.map(exam => {
                                const info = links[exam.id];
                                const url = info?.token ? buildPortalUrl(info.token) : null;
                                return (
                                    <div key={exam.id} className="p-6 space-y-4">
                                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                            <div>
                                                <div className="flex items-center gap-2.5 flex-wrap">
                                                    <h3 className="text-base font-bold text-slate-900">{exam.title}</h3>
                                                    <code className="text-xs font-mono bg-slate-100 text-slate-700 px-2 py-0.5 rounded border border-slate-200">
                                                        Code: {exam.exam_code}
                                                    </code>
                                                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                                        {exam.status}
                                                    </span>
                                                </div>
                                                <p className="text-xs text-slate-500 mt-1">
                                                    Invigilator must enter Exam Code <strong>{exam.exam_code}</strong> after opening the link.
                                                </p>
                                            </div>

                                            <div className="flex items-center gap-2 flex-wrap">
                                                {!info?.hasActiveLink ? (
                                                    <button
                                                        onClick={() => fetchLink(exam.id, true)}
                                                        disabled={info?.loading}
                                                        className="px-4 py-2 bg-primary hover:bg-black text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 transition-colors disabled:opacity-50"
                                                    >
                                                        <KeyRound size={14} />
                                                        {info?.loading ? 'Generating...' : 'Generate Invigilator Link'}
                                                    </button>
                                                ) : (
                                                    <>
                                                        <button
                                                            onClick={() => handleRotate(exam.id)}
                                                            disabled={info?.loading}
                                                            className="px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 text-xs font-semibold rounded-lg flex items-center gap-1.5 transition-colors"
                                                        >
                                                            <RefreshCw size={14} />
                                                            Rotate Link
                                                        </button>
                                                        <button
                                                            onClick={() => handleRevoke(exam.id)}
                                                            disabled={info?.loading}
                                                            className="px-3 py-2 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-semibold rounded-lg flex items-center gap-1.5 transition-colors"
                                                        >
                                                            <ShieldOff size={14} />
                                                            Revoke
                                                        </button>
                                                    </>
                                                )}
                                            </div>
                                        </div>

                                        {url && (
                                            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                                                <input
                                                    type="text"
                                                    readOnly
                                                    value={url}
                                                    onClick={e => (e.target as HTMLInputElement).select()}
                                                    className="flex-1 bg-white border border-slate-200 rounded-md px-3 py-2 text-xs font-mono text-slate-700 outline-none"
                                                />
                                                <div className="flex items-center gap-2 shrink-0">
                                                    <button
                                                        onClick={() => handleCopy(exam.id, info!.token!)}
                                                        className="px-3.5 py-2 bg-primary hover:bg-black text-white text-xs font-semibold rounded-md flex items-center gap-1.5 transition-colors"
                                                    >
                                                        {copiedId === exam.id ? <Check size={14} /> : <Copy size={14} />}
                                                        {copiedId === exam.id ? 'Copied' : 'Copy Link'}
                                                    </button>
                                                    <a
                                                        href={url}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        className="px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 text-xs font-semibold rounded-md flex items-center gap-1.5 transition-colors"
                                                    >
                                                        <ExternalLink size={14} />
                                                        Open
                                                    </a>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                {otherExams.length > 0 && (
                    <div className="bg-white rounded-xl border border-slate-200 p-5 text-xs text-slate-500">
                        <p className="font-semibold text-slate-700 mb-1">Other Exams (QR Verification OFF)</p>
                        <p>
                            {otherExams.length} exam(s) use standard direct entry without QR verification. You can enable QR verification in draft exam settings if needed.
                        </p>
                    </div>
                )}
            </div>
        </div>
    );
}

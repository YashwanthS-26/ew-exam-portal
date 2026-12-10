import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import api from '../lib/api';
import socketService from '../lib/socket';
import { 
    Trophy, 
    FileText, 
    Users, 
    Award, 
    Target,
    Activity,
    Trash2,
    PlusCircle,
    X,
    AlertTriangle
} from 'lucide-react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

interface ResultsProps {
    preSelectedExamId?: string;
}

export default function Results({ preSelectedExamId }: ResultsProps) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [selectedExamId, setSelectedExamId] = useState<string | null>(preSelectedExamId || null);
    const [selectedResultIds, setSelectedResultIds] = useState<string[]>([]);
    const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
    const [deleteReason, setDeleteReason] = useState('');
    const [deleting, setDeleting] = useState(false);

    // Grace marks modal state
    const [showGraceModal, setShowGraceModal] = useState(false);
    const [graceScope, setGraceScope] = useState<'all' | 'selected'>('all');
    const [graceInput, setGraceInput] = useState('1');
    const [graceReason, setGraceReason] = useState('');
    const [applyingGrace, setApplyingGrace] = useState(false);

    const { data: exams } = useQuery({
        queryKey: ['exams'],
        queryFn: async () => {
            const { data } = await api.get('/exams');
            return data as any[];
        },
    });

    const { data: results, isLoading, refetch } = useQuery({
        queryKey: ['results', selectedExamId],
        queryFn: async () => {
            if (selectedExamId) {
                const { data } = await api.get(`/exams/${selectedExamId}/results`);
                return data as any[];
            }
            const { data } = await api.get('/exams/results');
            return data as any[];
        },
        enabled: true,
        refetchInterval: 30000,
    });

    const refetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Coalesce burst real-time submissions (e.g. 100 simultaneous ends) into one debounced refetch
    useEffect(() => {
        const socket = socketService.connect();
        if (!socket) return;

        socket.emit('admin_join');

        const handleSubmitted = () => {
            if (refetchTimerRef.current) return;
            refetchTimerRef.current = setTimeout(() => {
                refetchTimerRef.current = null;
                refetch();
            }, 1500);
        };

        socket.on('student_submitted', handleSubmitted);

        return () => {
            if (refetchTimerRef.current) {
                clearTimeout(refetchTimerRef.current);
                refetchTimerRef.current = null;
            }
            socket.off('student_submitted', handleSubmitted);
        };
    }, [refetch]);

    const completedExams = exams?.filter((e: any) => ['ACTIVE', 'ENDED'].includes(e.status)) || [];

    const sortedResults = results
        ? [...results].sort((a: any, b: any) => (b.score || 0) - (a.score || 0))
        : [];

    const topScore = sortedResults.reduce((max: number, r: any) => Math.max(max, r.score || 0), 0) || 0;
    const avgScore = sortedResults.length > 0
        ? (sortedResults.reduce((sum: number, r: any) => sum + (r.score || 0), 0) / sortedResults.length).toFixed(1)
        : '0';

    useEffect(() => {
        setSelectedResultIds([]);
    }, [selectedExamId]);

    const toggleSelectResult = (resId: string) => {
        setSelectedResultIds(prev =>
            prev.includes(resId) ? prev.filter(id => id !== resId) : [...prev, resId]
        );
    };

    const toggleSelectAll = () => {
        if (!sortedResults.length) return;
        if (selectedResultIds.length === sortedResults.length) {
            setSelectedResultIds([]);
        } else {
            setSelectedResultIds(sortedResults.map((r: any) => r.result_id || r.id));
        }
    };

    const handleDeleteResult = async () => {
        if (!deleteTarget) return;
        const targetExamId = deleteTarget.exam_id || deleteTarget.exam?.id || selectedExamId;
        const targetResultId = deleteTarget.result_id || deleteTarget.id;
        if (!targetExamId) {
            toast.error('Unable to determine exam ID for this result.');
            return;
        }
        setDeleting(true);
        try {
            await api.delete(`/exams/${targetExamId}/results/${targetResultId}`, {
                data: { reason: deleteReason.trim() || undefined },
            });
            toast.success(`Deleted result for ${deleteTarget.student_name} (${deleteTarget.roll_number}).`);
            setSelectedResultIds(prev => prev.filter(id => id !== targetResultId));
            setDeleteTarget(null);
            setDeleteReason('');
            await refetch();
            queryClient.invalidateQueries({ queryKey: ['results'] });
        } catch (err: any) {
            toast.error(err.response?.data?.error || 'Failed to delete result');
        }
        setDeleting(false);
    };

    const handleApplyGraceMarks = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!selectedExamId) {
            toast.error('Please select a specific exam first.');
            return;
        }
        const parsedGrace = Number(graceInput);
        if (!Number.isFinite(parsedGrace) || parsedGrace < 0) {
            toast.error('Please enter a valid non-negative number of grace marks.');
            return;
        }
        if (graceScope === 'selected' && selectedResultIds.length === 0) {
            toast.error('Select at least one student result first.');
            return;
        }
        setApplyingGrace(true);
        try {
            const { data } = await api.post(`/exams/${selectedExamId}/results/grace-marks`, {
                graceMarks: parsedGrace,
                scope: graceScope,
                resultIds: graceScope === 'selected' ? selectedResultIds : undefined,
                reason: graceReason.trim() || undefined,
            });
            toast.success(data.message || 'Grace marks applied successfully!');
            setShowGraceModal(false);
            setGraceReason('');
            await refetch();
            queryClient.invalidateQueries({ queryKey: ['results'] });
        } catch (err: any) {
            toast.error(err.response?.data?.error || 'Failed to apply grace marks');
        }
        setApplyingGrace(false);
    };

    const generatePDF = () => {
        if (!sortedResults || sortedResults.length === 0) return;

        const doc = new jsPDF();
        
        // Header
        doc.setFontSize(18);
        doc.setTextColor(15, 23, 42);
        doc.text('EW SHIKEN Exam Results', 14, 22);
        
        doc.setFontSize(11);
        doc.setTextColor(100, 116, 139);
        
        const examName = selectedExamId 
            ? completedExams.find((e: any) => e.id === selectedExamId)?.title || 'Selected Exam'
            : 'All Exams';
        
        doc.text(`Exam: ${examName}`, 14, 30);
        doc.text(`Generated: ${new Date().toLocaleString()}`, 14, 36);
        
        // Stats
        doc.text(`Total Submissions: ${sortedResults.length}`, 14, 44);
        doc.text(`Average Score: ${avgScore}`, 80, 44);
        doc.text(`Top Score: ${topScore}`, 140, 44);

        // Table
        const tableData = sortedResults.map((r: any, index: number) => {
            const percentage = r.percentage !== undefined ? r.percentage : (r.total_marks > 0 ? Math.round((r.score / r.total_marks) * 100) : 0);
            const attempted = r.attempted !== undefined ? r.attempted : ((r.correct_count || 0) + (r.wrong_count || 0));
            const correct = r.correct_count ?? 0;
            const orig = r.original_score ?? r.score ?? 0;
            const grace = r.grace_marks ?? 0;
            return [
                (index + 1).toString(),
                r.student_name || '—',
                r.roll_number || '—',
                r.exam?.title || '—',
                `${orig}`,
                `+${grace}`,
                `${r.score ?? '—'} (${percentage}%)`,
                correct.toString(),
                attempted.toString(),
                (r.total_marks ?? '—').toString(),
                r.status || '—',
                r.submitted_at ? new Date(r.submitted_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
            ];
        });

        autoTable(doc, {
            startY: 52,
            head: [['Rank', 'Student', 'Roll No.', 'Exam', 'Orig.', 'Grace', 'Final Score', 'Correct', 'Attempted', 'Max', 'Status', 'Submitted At']],
            body: tableData,
            theme: 'grid',
            headStyles: { fillColor: [15, 23, 42] },
            styles: { fontSize: 7.5, cellPadding: 2 },
            alternateRowStyles: { fillColor: [248, 250, 252] },
        });

        doc.save(`Exam_Results_${new Date().getTime()}.pdf`);
    };

    return (
        <div className="flex-1 overflow-y-auto p-6 md:p-8 bg-slate-50 min-h-full">
            <div className="max-w-7xl mx-auto space-y-8">
                {/* Header */}
                <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
                    <div>
                        <h2 className="text-2xl font-bold text-slate-900">Exam Results</h2>
                        <p className="text-sm text-slate-500 mt-1">Live results — updates automatically when students submit.</p>
                    </div>
                    <div className="flex items-center gap-3 print:hidden">
                        {/* Exam Filter */}
                        <div className="relative min-w-[240px]">
                            <select
                                value={selectedExamId || ''}
                                onChange={e => setSelectedExamId(e.target.value || null)}
                                className="w-full appearance-none bg-white border border-slate-200 text-slate-700 text-sm font-medium py-2.5 pl-4 pr-10 rounded-md focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary shadow-sm cursor-pointer"
                            >
                                <option value="">All Exams</option>
                                {completedExams.map((e: any) => (
                                    <option key={e.id} value={e.id}>{e.title} ({e.exam_code})</option>
                                ))}
                            </select>
                            <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-3 text-slate-500">
                                <svg className="fill-current h-4 w-4" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
                                    <path d="M9.293 12.95l.707.707L15.657 8l-1.414-1.414L10 10.828 5.757 6.586 4.343 8z" />
                                </svg>
                            </div>
                        </div>
                        <button
                            onClick={() => {
                                if (!selectedExamId) {
                                    toast.error('Select a specific exam from the dropdown first.');
                                    return;
                                }
                                setGraceScope(selectedResultIds.length > 0 ? 'selected' : 'all');
                                setShowGraceModal(true);
                            }}
                            disabled={!sortedResults.length}
                            className="bg-indigo-50 border border-indigo-200 text-indigo-700 text-sm font-semibold py-2.5 px-4 rounded-md hover:bg-indigo-100 transition-colors shadow-sm flex items-center gap-2 shrink-0 disabled:opacity-50"
                            title={selectedExamId ? 'Apply Common Grace Marks' : 'Select a specific exam to apply grace marks'}
                        >
                            <PlusCircle size={16} />
                            <span className="hidden sm:inline">
                                {selectedResultIds.length > 0 ? `Grace Marks (${selectedResultIds.length})` : 'Apply Grace Marks'}
                            </span>
                        </button>
                        <button 
                            onClick={generatePDF} 
                            className="bg-primary text-white text-sm font-medium py-2.5 px-4 rounded-md hover:bg-black transition-colors shadow-sm flex items-center gap-2 shrink-0"
                            title="Export Results as PDF"
                            disabled={!results || results.length === 0}
                        >
                            <FileText size={16} />
                            <span className="hidden sm:inline">Export PDF</span>
                        </button>
                    </div>
                </div>

                {/* Stats */}
                {results && results.length > 0 && (
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                        <div className="bg-white rounded-xl p-6 border border-slate-200 shadow-sm flex items-center gap-5">
                            <div className="w-12 h-12 bg-blue-50 rounded-lg flex items-center justify-center shrink-0">
                                <Users className="text-primary" size={24} />
                            </div>
                            <div>
                                <p className="text-sm font-medium text-slate-500 uppercase tracking-wider">Total Submissions</p>
                                <p className="text-3xl font-bold text-slate-900 mt-0.5">{results.length}</p>
                            </div>
                        </div>

                        <div className="bg-white rounded-xl p-6 border border-slate-200 shadow-sm flex items-center gap-5">
                            <div className="w-12 h-12 bg-purple-50 rounded-lg flex items-center justify-center shrink-0">
                                <Target className="text-purple-600" size={24} />
                            </div>
                            <div>
                                <p className="text-sm font-medium text-slate-500 uppercase tracking-wider">Average Score</p>
                                <p className="text-3xl font-bold text-slate-900 mt-0.5">{avgScore}</p>
                            </div>
                        </div>

                        <div className="bg-white rounded-xl p-6 border border-slate-200 shadow-sm flex items-center gap-5">
                            <div className="w-12 h-12 bg-amber-50 rounded-lg flex items-center justify-center shrink-0">
                                <Award className="text-amber-600" size={24} />
                            </div>
                            <div>
                                <p className="text-sm font-medium text-slate-500 uppercase tracking-wider">Top Score</p>
                                <p className="text-3xl font-bold text-amber-600 mt-0.5">{topScore}</p>
                            </div>
                        </div>
                    </div>
                )}

                {/* Results Table */}
                <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
                    <div className="px-6 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-4 bg-slate-50">
                        <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2 shrink-0">
                            <Trophy size={18} className="text-amber-500" />
                            Performance Leaderboard
                        </h3>
                        <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-100 px-3 py-1 rounded-full">
                            <span className="relative flex h-2 w-2">
                                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                            </span>
                            <span className="text-[11px] font-bold text-emerald-700 tracking-wider uppercase">Live</span>
                        </div>
                    </div>

                    {isLoading ? (
                        <div className="py-20 flex flex-col items-center justify-center text-center">
                            <Activity size={40} className="text-slate-300 mb-3 animate-pulse" />
                            <p className="text-slate-500 text-sm font-medium">Loading results...</p>
                        </div>
                    ) : !results || results.length === 0 ? (
                        <div className="py-20 flex flex-col items-center justify-center text-center">
                            <FileText size={48} strokeWidth={1} className="text-slate-300 mb-4" />
                            <p className="text-slate-500 text-sm font-medium">No results yet. Results appear as students submit.</p>
                        </div>
                    ) : (
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                                <thead>
                                    <tr className="bg-white border-b border-slate-200">
                                        {selectedExamId && (
                                            <th className="px-4 py-3 w-10">
                                                <input
                                                    type="checkbox"
                                                    checked={sortedResults.length > 0 && selectedResultIds.length === sortedResults.length}
                                                    onChange={toggleSelectAll}
                                                    className="w-4 h-4 accent-primary rounded cursor-pointer"
                                                    title="Select all rows"
                                                />
                                            </th>
                                        )}
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider w-14">Rank</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Student</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Roll No.</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Exam</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Original</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Grace</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Final Score</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Correct</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Attempted</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Max</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Status</th>
                                        <th className="px-5 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider">Submitted At</th>
                                        <th className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider text-right print:hidden">Actions</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-100">
                                    {sortedResults.map((result: any, index: number) => {
                                        const resRowId = result.result_id || result.id;
                                        const percentage = result.percentage !== undefined ? result.percentage : (result.total_marks > 0
                                            ? Math.round((result.score / result.total_marks) * 100)
                                            : 0);
                                        const attempted = result.attempted !== undefined ? result.attempted : ((result.correct_count || 0) + (result.wrong_count || 0));
                                        const correct = result.correct_count ?? 0;
                                        const isTopThree = index < 3;
                                        const originalScore = result.original_score ?? result.score ?? 0;
                                        const graceMarks = result.grace_marks ?? 0;
                                            
                                        return (
                                            <tr key={resRowId} className={`hover:bg-slate-50 transition-colors ${selectedResultIds.includes(resRowId) ? 'bg-indigo-50/40' : ''}`}>
                                                {selectedExamId && (
                                                    <td className="px-4 py-4">
                                                        <input
                                                            type="checkbox"
                                                            checked={selectedResultIds.includes(resRowId)}
                                                            onChange={() => toggleSelectResult(resRowId)}
                                                            className="w-4 h-4 accent-primary rounded cursor-pointer"
                                                        />
                                                    </td>
                                                )}
                                                <td className="px-5 py-4">
                                                    <span className={`flex items-center justify-center w-6 h-6 rounded-full text-xs font-bold ${
                                                        index === 0 ? 'bg-amber-100 text-amber-700' :
                                                        index === 1 ? 'bg-slate-200 text-slate-700' :
                                                        index === 2 ? 'bg-orange-100 text-orange-800' :
                                                        'text-slate-500'
                                                    }`}>
                                                        {index + 1}
                                                    </span>
                                                </td>
                                                <td className="px-5 py-4">
                                                    <p className={`text-sm font-semibold ${isTopThree ? 'text-slate-900' : 'text-slate-700'}`}>
                                                        {result.student_name || '—'}
                                                    </p>
                                                </td>
                                                <td className="px-5 py-4">
                                                    <code className="text-xs font-mono text-slate-600 bg-slate-100 px-2 py-1 rounded">
                                                        {result.roll_number || '—'}
                                                    </code>
                                                </td>
                                                <td className="px-5 py-4 text-sm text-slate-600 font-medium">
                                                    {result.exam?.title || '—'}
                                                </td>
                                                <td className="px-5 py-4 text-sm font-semibold text-slate-600">
                                                    {originalScore}
                                                </td>
                                                <td className="px-5 py-4">
                                                    {graceMarks > 0 ? (
                                                        <span className="text-xs font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 px-2 py-0.5 rounded">
                                                            +{graceMarks}
                                                        </span>
                                                    ) : (
                                                        <span className="text-xs text-slate-400">0</span>
                                                    )}
                                                </td>
                                                <td className="px-5 py-4">
                                                    <div className="flex items-center gap-2">
                                                        <span className={`text-sm font-bold ${
                                                            percentage >= 80 ? 'text-emerald-600' : 
                                                            percentage >= 50 ? 'text-slate-600' : 
                                                            'text-red-600'
                                                        }`}>
                                                            {result.score ?? '—'}
                                                        </span>
                                                        <span className="text-xs font-medium text-slate-500 bg-slate-100 px-1.5 py-0.5 rounded">
                                                            {percentage}%
                                                        </span>
                                                    </div>
                                                </td>
                                                <td className="px-5 py-4 text-sm font-semibold text-emerald-600">{correct}</td>
                                                <td className="px-5 py-4 text-sm text-slate-600 font-medium">{attempted}</td>
                                                <td className="px-5 py-4 text-sm text-slate-500 font-medium">{result.total_marks ?? '—'}</td>
                                                <td className="px-5 py-4">
                                                    <span className={`px-2.5 py-1 rounded-md text-[11px] font-bold tracking-wide uppercase ${
                                                        result.status === 'SUBMITTED' 
                                                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' 
                                                            : 'bg-slate-100 text-slate-600 border border-slate-200'
                                                    }`}>
                                                        {result.status}
                                                    </span>
                                                </td>
                                                <td className="px-5 py-4 text-xs text-slate-500 font-medium">
                                                    {result.submitted_at ? new Date(result.submitted_at).toLocaleString([], {
                                                        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
                                                    }) : '—'}
                                                </td>
                                                <td className="px-4 py-4 text-right print:hidden">
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            setDeleteTarget(result);
                                                            setDeleteReason('');
                                                        }}
                                                        title="Delete Result"
                                                        className="p-1.5 rounded-md text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                                                    >
                                                        <Trash2 size={16} />
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            </div>

            {/* Delete Result Confirmation Modal */}
            {deleteTarget && createPortal(
                <div className="fixed inset-0 bg-slate-900/40 z-[100] flex items-center justify-center p-4 backdrop-blur-sm">
                    <div className="bg-white rounded-xl shadow-xl border border-slate-200 w-full max-w-md overflow-hidden">
                        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
                            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                                <AlertTriangle size={18} className="text-red-600" />
                                Delete Student Result?
                            </h3>
                            <button onClick={() => setDeleteTarget(null)} className="text-slate-400 hover:text-slate-600">
                                <X size={18} />
                            </button>
                        </div>
                        <div className="p-6 space-y-4">
                            <p className="text-sm text-slate-700">
                                This removes <strong>{deleteTarget.student_name}</strong> ({deleteTarget.roll_number}) from active exam results. Attempt answers and audit logs remain preserved in the database.
                            </p>
                            <div>
                                <label className="block text-xs font-semibold text-slate-600 mb-1.5">Reason (Optional)</label>
                                <input
                                    type="text"
                                    value={deleteReason}
                                    onChange={e => setDeleteReason(e.target.value)}
                                    placeholder="e.g. Disqualified / Test entry"
                                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-red-500"
                                />
                            </div>
                        </div>
                        <div className="px-6 py-4 border-t border-slate-100 bg-slate-50 flex justify-end gap-3">
                            <button onClick={() => setDeleteTarget(null)} className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-200 rounded-lg">
                                Cancel
                            </button>
                            <button
                                onClick={handleDeleteResult}
                                disabled={deleting}
                                className="px-4 py-2 text-sm font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50"
                            >
                                {deleting ? 'Deleting...' : 'Delete Result'}
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}

            {/* Apply Common Grace Marks Modal */}
            {showGraceModal && createPortal(
                <div className="fixed inset-0 bg-slate-900/40 z-[100] flex items-center justify-center p-4 backdrop-blur-sm">
                    <form onSubmit={handleApplyGraceMarks} className="bg-white rounded-xl shadow-xl border border-slate-200 w-full max-w-md overflow-hidden">
                        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
                            <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                                <PlusCircle size={18} className="text-indigo-600" />
                                Apply Common Grace Marks
                            </h3>
                            <button type="button" onClick={() => setShowGraceModal(false)} className="text-slate-400 hover:text-slate-600">
                                <X size={18} />
                            </button>
                        </div>
                        <div className="p-6 space-y-4">
                            <div>
                                <label className="block text-xs font-semibold text-slate-600 mb-2">Target Scope</label>
                                <div className="grid grid-cols-2 gap-2">
                                    <button
                                        type="button"
                                        onClick={() => setGraceScope('all')}
                                        className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors ${graceScope === 'all' ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-white border-slate-200 text-slate-600'}`}
                                    >
                                        All Results ({sortedResults.length})
                                    </button>
                                    <button
                                        type="button"
                                        disabled={selectedResultIds.length === 0}
                                        onClick={() => setGraceScope('selected')}
                                        className={`px-3 py-2 rounded-lg text-xs font-semibold border transition-colors disabled:opacity-40 ${graceScope === 'selected' ? 'bg-indigo-50 border-indigo-300 text-indigo-700' : 'bg-white border-slate-200 text-slate-600'}`}
                                    >
                                        Selected Only ({selectedResultIds.length})
                                    </button>
                                </div>
                            </div>

                            <div>
                                <label className="block text-xs font-semibold text-slate-600 mb-1.5">Common Grace Marks</label>
                                <input
                                    type="number"
                                    min="0"
                                    step="0.5"
                                    required
                                    value={graceInput}
                                    onChange={e => setGraceInput(e.target.value)}
                                    className="w-full px-3 py-2 text-sm font-semibold border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                />
                                <p className="text-[11px] text-slate-500 mt-1.5 leading-relaxed">
                                    Final marks are computed as <strong>min(Max Marks, Original Score + Grace Marks)</strong>. Re-applying replaces previous grace marks rather than stacking them (use 0 to clear grace marks).
                                </p>
                            </div>

                            <div>
                                <label className="block text-xs font-semibold text-slate-600 mb-1.5">Reason (Optional)</label>
                                <input
                                    type="text"
                                    value={graceReason}
                                    onChange={e => setGraceReason(e.target.value)}
                                    placeholder="e.g. Question #4 ambiguous option credit"
                                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500"
                                />
                            </div>
                        </div>
                        <div className="px-6 py-4 border-t border-slate-100 bg-slate-50 flex justify-end gap-3">
                            <button type="button" onClick={() => setShowGraceModal(false)} className="px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-200 rounded-lg">
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={applyingGrace}
                                className="px-5 py-2 text-sm font-semibold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-50"
                            >
                                {applyingGrace ? 'Applying...' : 'Apply Grace Marks'}
                            </button>
                        </div>
                    </form>
                </div>,
                document.body
            )}
        </div>
    );
}

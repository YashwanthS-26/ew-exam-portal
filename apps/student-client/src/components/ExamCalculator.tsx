import React, { useEffect, useRef, useState } from 'react';
import { X, Delete, GripHorizontal, RotateCcw } from 'lucide-react';
import { type AngleMode, evaluateExpression, formatCalcNumber } from '../lib/calculatorEngine';

interface ExamCalculatorProps {
    onClose: () => void;
}

export default function ExamCalculator({ onClose }: ExamCalculatorProps) {
    const [expression, setExpression] = useState('');
    const [displayResult, setDisplayResult] = useState('0');
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [angleMode, setAngleMode] = useState<AngleMode>('DEG');
    const [memory, setMemory] = useState<number>(0);
    const [justEvaluated, setJustEvaluated] = useState(false);

    // Floating drag state (clamped within viewport bounds)
    const [pos, setPos] = useState<{ x: number; y: number }>(() => {
        const w = typeof window !== 'undefined' ? window.innerWidth : 1200;
        return { x: Math.max(24, w - 680), y: 80 };
    });
    const dragOffsetRef = useRef<{ dx: number; dy: number; dragging: boolean }>({ dx: 0, dy: 0, dragging: false });
    const panelRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        panelRef.current?.focus();
    }, []);

    useEffect(() => {
        const onMouseMove = (e: MouseEvent) => {
            if (!dragOffsetRef.current.dragging) return;
            const maxX = Math.max(8, window.innerWidth - 360);
            const maxY = Math.max(8, window.innerHeight - 460);
            const nextX = Math.min(Math.max(8, e.clientX - dragOffsetRef.current.dx), maxX);
            const nextY = Math.min(Math.max(8, e.clientY - dragOffsetRef.current.dy), maxY);
            setPos({ x: nextX, y: nextY });
        };
        const onMouseUp = () => {
            dragOffsetRef.current.dragging = false;
        };
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);
        return () => {
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
        };
    }, []);

    const startDrag = (e: React.MouseEvent) => {
        dragOffsetRef.current = {
            dx: e.clientX - pos.x,
            dy: e.clientY - pos.y,
            dragging: true,
        };
    };

    const appendToken = (tok: string, isOperator = false) => {
        setErrorMsg(null);
        setExpression(prev => {
            if (justEvaluated) {
                setJustEvaluated(false);
                if (isOperator && displayResult !== 'Error') {
                    return displayResult + tok;
                }
                return tok;
            }
            return prev + tok;
        });
    };

    const handleClearEntry = () => {
        setErrorMsg(null);
        setExpression('');
        setDisplayResult('0');
        setJustEvaluated(false);
    };

    const handleAllClear = () => {
        setErrorMsg(null);
        setExpression('');
        setDisplayResult('0');
        setMemory(0);
        setJustEvaluated(false);
    };

    const handleBackspace = () => {
        setErrorMsg(null);
        if (justEvaluated) {
            setJustEvaluated(false);
            setExpression('');
            setDisplayResult('0');
            return;
        }
        setExpression(prev => {
            const trimmed = prev.slice(0, -1);
            if (!trimmed) setDisplayResult('0');
            return trimmed;
        });
    };

    const handleEquals = () => {
        const target = expression.trim() || displayResult;
        if (!target || target === '0' && !expression.trim()) {
            setDisplayResult('0');
            return;
        }
        const res = evaluateExpression(target, angleMode);
        if (!res.ok) {
            setErrorMsg(res.error);
            setDisplayResult('Error');
            setJustEvaluated(false);
            return;
        }
        setErrorMsg(null);
        setDisplayResult(res.formatted);
        setJustEvaluated(true);
    };

    const toggleSign = () => {
        setErrorMsg(null);
        if (justEvaluated && displayResult !== 'Error') {
            const val = Number(displayResult);
            if (Number.isFinite(val)) {
                const flipped = formatCalcNumber(-val);
                setExpression(flipped);
                setDisplayResult(flipped);
                setJustEvaluated(false);
                return;
            }
        }
        setExpression(prev => {
            if (!prev) return '-';
            if (prev.startsWith('-(') && prev.endsWith(')')) return prev.slice(2, -1);
            if (prev.startsWith('-') && /^[0-9.]+$/.test(prev.slice(1))) return prev.slice(1);
            return `-(${prev})`;
        });
    };

    const resolveCurrentNumber = (): number | null => {
        if (expression.trim()) {
            const evaled = evaluateExpression(expression, angleMode);
            if (evaled.ok) return evaled.value;
            return null;
        }
        const n = Number(displayResult);
        return Number.isFinite(n) ? n : null;
    };

    const handleMemory = (action: 'MC' | 'MR' | 'M+' | 'M-') => {
        setErrorMsg(null);
        if (action === 'MC') {
            setMemory(0);
            return;
        }
        if (action === 'MR') {
            appendToken(formatCalcNumber(memory), false);
            return;
        }
        const current = resolveCurrentNumber();
        if (current === null) {
            setErrorMsg('Cannot store invalid value in memory');
            return;
        }
        if (action === 'M+') setMemory(prev => prev + current);
        if (action === 'M-') setMemory(prev => prev - current);
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        const key = e.key;
        if (key === 'Escape') {
            e.stopPropagation();
            onClose();
            return;
        }
        if (/^[0-9.()+\-*/^%]$/.test(key)) {
            e.preventDefault();
            e.stopPropagation();
            const isOp = ['+', '-', '*', '/', '^', '%'].includes(key);
            appendToken(key, isOp);
            return;
        }
        if (key === 'Enter' || key === '=') {
            e.preventDefault();
            e.stopPropagation();
            handleEquals();
            return;
        }
        if (key === 'Backspace') {
            e.preventDefault();
            e.stopPropagation();
            handleBackspace();
        }
    };

    const sciButtons: Array<{ label: string; insert: string; op?: boolean }> = [
        { label: 'sin', insert: 'sin(' },
        { label: 'cos', insert: 'cos(' },
        { label: 'tan', insert: 'tan(' },
        { label: 'asin', insert: 'asin(' },
        { label: 'acos', insert: 'acos(' },
        { label: 'atan', insert: 'atan(' },
        { label: 'x²', insert: 'sqr(' },
        { label: '√', insert: 'sqrt(' },
        { label: 'xʸ', insert: '^', op: true },
        { label: '1/x', insert: 'inv(' },
        { label: 'n!', insert: '!', op: true },
        { label: '|x|', insert: 'abs(' },
        { label: 'log', insert: 'log(' },
        { label: 'ln', insert: 'ln(' },
        { label: 'π', insert: 'pi' },
        { label: 'e', insert: 'e' },
        { label: '(', insert: '(' },
        { label: ')', insert: ')' },
    ];

    return (
        <div
            ref={panelRef}
            tabIndex={0}
            onKeyDown={handleKeyDown}
            style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
            className="fixed z-40 w-[348px] bg-slate-900 text-slate-100 rounded-2xl shadow-2xl border border-slate-700/80 overflow-hidden outline-none select-none"
        >
            {/* Header / Drag Handle */}
            <div
                onMouseDown={startDrag}
                className="px-4 py-2.5 bg-slate-800/90 border-b border-slate-700 flex items-center justify-between cursor-move"
            >
                <div className="flex items-center gap-2">
                    <GripHorizontal size={16} className="text-slate-400" />
                    <span className="text-xs font-bold tracking-wider uppercase text-slate-200">Scientific Calculator</span>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => setAngleMode(m => (m === 'DEG' ? 'RAD' : 'DEG'))}
                        className="px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-500 text-[11px] font-bold text-white transition-colors"
                        title="Toggle Degrees / Radians"
                    >
                        {angleMode}
                    </button>
                    <button
                        type="button"
                        onClick={onClose}
                        className="p-1 rounded-md text-slate-400 hover:text-white hover:bg-slate-700 transition-colors"
                        title="Close Calculator (Esc)"
                    >
                        <X size={16} />
                    </button>
                </div>
            </div>

            {/* Display */}
            <div className="px-4 py-3 bg-slate-950/70 border-b border-slate-800 select-text">
                <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1 h-4">
                    <span className="font-mono">{memory !== 0 ? `M = ${formatCalcNumber(memory)}` : ''}</span>
                    {errorMsg && <span className="text-red-400 font-medium truncate ml-2">{errorMsg}</span>}
                </div>
                <div className="text-right font-mono text-xs text-slate-400 min-h-[18px] break-all">
                    {expression || '0'}
                </div>
                <div className="text-right font-mono text-2xl font-bold text-white tracking-tight truncate mt-0.5">
                    {displayResult}
                </div>
            </div>

            {/* Memory + Edit Bar */}
            <div className="grid grid-cols-6 gap-1.5 px-3 pt-3">
                {(['MC', 'MR', 'M+', 'M-'] as const).map(m => (
                    <button
                        key={m}
                        type="button"
                        onClick={() => handleMemory(m)}
                        className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-indigo-300 transition-colors"
                    >
                        {m}
                    </button>
                ))}
                <button
                    type="button"
                    onClick={handleClearEntry}
                    className="py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-bold text-amber-300 transition-colors"
                    title="Clear Expression"
                >
                    C
                </button>
                <button
                    type="button"
                    onClick={handleAllClear}
                    className="py-1.5 rounded-lg bg-red-900/60 hover:bg-red-800/80 text-xs font-bold text-red-200 flex items-center justify-center gap-0.5 transition-colors"
                    title="All Clear (including Memory)"
                >
                    <RotateCcw size={11} /> AC
                </button>
            </div>

            {/* Scientific Grid (6 columns) */}
            <div className="grid grid-cols-6 gap-1.5 px-3 pt-2">
                {sciButtons.map(b => (
                    <button
                        key={b.label}
                        type="button"
                        onClick={() => appendToken(b.insert, Boolean(b.op))}
                        className="py-1.5 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-xs font-semibold text-slate-200 transition-colors"
                    >
                        {b.label}
                    </button>
                ))}
            </div>

            {/* Main Keypad (5 columns) */}
            <div className="grid grid-cols-5 gap-1.5 p-3">
                <button type="button" onClick={() => appendToken('7')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">7</button>
                <button type="button" onClick={() => appendToken('8')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">8</button>
                <button type="button" onClick={() => appendToken('9')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">9</button>
                <button type="button" onClick={() => appendToken('/', true)} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-sm text-amber-300">÷</button>
                <button type="button" onClick={handleBackspace} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-sm text-slate-300 flex items-center justify-center" title="Backspace">
                    <Delete size={16} />
                </button>

                <button type="button" onClick={() => appendToken('4')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">4</button>
                <button type="button" onClick={() => appendToken('5')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">5</button>
                <button type="button" onClick={() => appendToken('6')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">6</button>
                <button type="button" onClick={() => appendToken('*', true)} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-sm text-amber-300">×</button>
                <button type="button" onClick={() => appendToken('%', true)} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-sm text-indigo-300">%</button>

                <button type="button" onClick={() => appendToken('1')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">1</button>
                <button type="button" onClick={() => appendToken('2')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">2</button>
                <button type="button" onClick={() => appendToken('3')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">3</button>
                <button type="button" onClick={() => appendToken('-', true)} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-sm text-amber-300">−</button>
                <button type="button" onClick={() => appendToken(' mod ', true)} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-xs text-indigo-300">mod</button>

                <button type="button" onClick={toggleSign} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-xs">+/−</button>
                <button type="button" onClick={() => appendToken('0')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">0</button>
                <button type="button" onClick={() => appendToken('.')} className="py-2.5 rounded-lg bg-slate-700/70 hover:bg-slate-600 font-bold text-sm">.</button>
                <button type="button" onClick={() => appendToken('+', true)} className="py-2.5 rounded-lg bg-slate-800 hover:bg-slate-700 font-bold text-sm text-amber-300">+</button>
                <button type="button" onClick={handleEquals} className="py-2.5 rounded-lg bg-blue-600 hover:bg-blue-500 font-bold text-base text-white shadow-sm">=</button>
            </div>
        </div>
    );
}

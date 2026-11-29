import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, XCircle } from 'lucide-react';

interface Props {
    children: ReactNode;
}

interface State {
    hasError: boolean;
    error: Error | null;
    errorInfo: ErrorInfo | null;
}

export class ErrorBoundary extends Component<Props, State> {
    public state: State = {
        hasError: false,
        error: null,
        errorInfo: null,
    };

    public static getDerivedStateFromError(error: Error): State {
        return { hasError: true, error, errorInfo: null };
    }

    public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
        console.error('[ErrorBoundary] Uncaught render exception:', error, errorInfo);
        this.setState({ error, errorInfo });
    }

    private handleReload = () => {
        window.location.reload();
    };

    private handleReturnToLogin = () => {
        sessionStorage.removeItem('examSession');
        window.location.href = '/';
    };

    private handleQuit = () => {
        if (typeof window !== 'undefined' && (window as any).electronAPI?.quitApp) {
            (window as any).electronAPI.quitApp();
        } else {
            window.close();
        }
    };

    public render() {
        if (this.state.hasError) {
            return (
                <div className="min-h-screen bg-slate-900 text-white flex items-center justify-center p-6 font-sans">
                    <div className="bg-slate-800 border border-slate-700 rounded-3xl p-8 max-w-lg w-full text-center shadow-2xl">
                        <div className="w-16 h-16 bg-red-500/10 border border-red-500/20 rounded-2xl flex items-center justify-center mx-auto mb-6 text-red-400">
                            <AlertTriangle size={36} />
                        </div>

                        <h1 className="text-2xl font-bold mb-2">Display Rendering Recovered</h1>
                        <p className="text-slate-400 text-sm mb-6 leading-relaxed">
                            An unexpected interface error was intercepted safely. Your exam answers and local session are preserved.
                        </p>

                        {this.state.error && (
                            <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-4 mb-6 text-left overflow-x-auto text-xs text-red-300 font-mono">
                                <p className="font-semibold text-slate-300 mb-1">Error Details:</p>
                                <p className="break-words">{this.state.error.message || String(this.state.error)}</p>
                            </div>
                        )}

                        <div className="flex flex-col sm:flex-row gap-3">
                            <button
                                onClick={this.handleReload}
                                className="flex-1 py-3 px-4 bg-blue-600 hover:bg-blue-500 active:bg-blue-700 text-white rounded-xl font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                            >
                                <RefreshCw size={18} />
                                Reload Application
                            </button>
                            <button
                                onClick={this.handleReturnToLogin}
                                className="py-3 px-4 bg-slate-700 hover:bg-slate-600 active:bg-slate-800 text-slate-200 rounded-xl font-semibold transition-colors cursor-pointer"
                            >
                                Return to Login
                            </button>
                            <button
                                onClick={this.handleQuit}
                                className="py-3 px-4 bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/20 rounded-xl font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                                title="Exit Application"
                            >
                                <XCircle size={18} />
                                Quit
                            </button>
                        </div>
                    </div>
                </div>
            );
        }

        return this.props.children;
    }
}

import { app, BrowserWindow, ipcMain, globalShortcut, Menu } from 'electron';
import * as path from 'path';
import * as crypto from 'crypto';
import { exec, execFile, execSync, ChildProcess } from 'child_process';

let mainWindow: BrowserWindow | null = null;
let isExamActive = false;
let taskbarHidden = false;
let quitSubmitted = false;
let quitInProgress = false;
let quitFallbackTimer: ReturnType<typeof setTimeout> | null = null;

// Security lifecycle state (single monitor instance, leak-free)
let monitorInterval: ReturnType<typeof setInterval> | null = null;
let activeScanChild: ChildProcess | null = null;
let isScanInFlight = false;
let isRestoringFullscreen = false;
let baselineStandardApps = new Set<string>();
let baselineCopilotPids = new Set<number>();
const lastEventAtByKey = new Map<string, number>();
let unregisteredShortcuts: string[] = [];

// Configurable allowlisted prohibited standard applications (browsers, AI desktops, comms, remote tools)
const BLOCKED_PROCESSES = [
    'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe',
    'ChatGPT.exe', 'Claude.exe', 'Gemini.exe', 'Perplexity.exe', 'Poe.exe',
    'Code.exe', 'Cursor.exe', 'windsurf.exe', 'Windsurf.exe',
    'Discord.exe', 'Telegram.exe', 'WhatsApp.exe',
    'AnyDesk.exe', 'TeamViewer.exe', 'TeamViewer_Service.exe',
];

const BLOCKED_STANDARD_NAMES = Array.from(
    new Set(BLOCKED_PROCESSES.map(p => p.replace(/\.exe$/i, '').toLowerCase()))
);

// Explicit Microsoft Copilot executables (Windows 11 Build 26300 verified: copilotapp.exe + copilotapphost.exe)
const COPILOT_PROCESS_NAMES = new Set([
    'copilotapp',
    'copilotapphost',
    'copilot',
]);

interface ProcessEntry {
    name: string;
    pid: number;
    hwnd: string;
    title: string;
}

interface SecurityEventPayload {
    id: string;
    eventType: string;
    severity: 'LOW' | 'MEDIUM' | 'HIGH';
    description: string;
    detectedAt: string;
    metadata?: Record<string, any>;
}

function emitSecurityEvent(params: {
    eventType: string;
    severity: 'LOW' | 'MEDIUM' | 'HIGH';
    description: string;
    dedupeKey: string;
    cooldownMs?: number;
    metadata?: Record<string, any>;
}) {
    if (!isExamActive) return;

    const now = Date.now();
    const cooldown = params.cooldownMs ?? 2500;
    const prev = lastEventAtByKey.get(params.dedupeKey) || 0;
    if (now - prev < cooldown) {
        return;
    }
    lastEventAtByKey.set(params.dedupeKey, now);

    // Keep map bounded cleanly
    if (lastEventAtByKey.size > 200) {
        for (const [k, ts] of lastEventAtByKey) {
            if (now - ts > 60_000) lastEventAtByKey.delete(k);
        }
    }

    const payload: SecurityEventPayload = {
        id: crypto.randomUUID(),
        eventType: params.eventType,
        severity: params.severity,
        description: params.description,
        detectedAt: new Date(now).toISOString(),
        metadata: params.metadata,
    };

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('exam-security-event', payload);
        mainWindow.webContents.send('exam-violation', params.eventType);
    }
}

function restoreLockdownWindow(reasonType: 'FULLSCREEN_EXIT_ATTEMPT' | 'WINDOW_FOCUS_LOST', description: string) {
    if (!isExamActive || !mainWindow || mainWindow.isDestroyed() || isRestoringFullscreen) return;
    isRestoringFullscreen = true;

    try {
        if (mainWindow.isMinimized()) mainWindow.restore();
        if (!mainWindow.isFullScreen()) mainWindow.setFullScreen(true);
        if (!mainWindow.isKiosk()) mainWindow.setKiosk(true);
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.focus();
    } catch (err) {
        console.error('[Electron] Window restoration warning:', err);
    } finally {
        setTimeout(() => {
            isRestoringFullscreen = false;
        }, 600);
    }

    emitSecurityEvent({
        eventType: reasonType,
        severity: reasonType === 'FULLSCREEN_EXIT_ATTEMPT' ? 'MEDIUM' : 'LOW',
        description,
        dedupeKey: reasonType,
        cooldownMs: reasonType === 'FULLSCREEN_EXIT_ATTEMPT' ? 2500 : 4000,
    });
}

// PowerShell snippet to hide/show Windows taskbar using Win32 API
function hideTaskbar() {
    if (taskbarHidden) return;
    try {
        execSync(`powershell -NoProfile -Command "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WinBar{[DllImport(\\"user32.dll\\")]public static extern IntPtr FindWindow(string a,string b);[DllImport(\\"user32.dll\\")]public static extern bool ShowWindow(IntPtr h,int n);}' -ErrorAction SilentlyContinue; [WinBar]::ShowWindow([WinBar]::FindWindow('Shell_TrayWnd',$null),0)"`, { timeout: 3000, windowsHide: true });
        taskbarHidden = true;
    } catch (e) {
        console.error('Failed to hide taskbar:', e);
    }
}

function showTaskbar() {
    if (!taskbarHidden) return;
    try {
        execSync(`powershell -NoProfile -Command "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WinBar{[DllImport(\\"user32.dll\\")]public static extern IntPtr FindWindow(string a,string b);[DllImport(\\"user32.dll\\")]public static extern bool ShowWindow(IntPtr h,int n);}' -ErrorAction SilentlyContinue; [WinBar]::ShowWindow([WinBar]::FindWindow('Shell_TrayWnd',$null),1)"`, { timeout: 3000, windowsHide: true });
        taskbarHidden = false;
    } catch (e) {
        console.error('Failed to show taskbar:', e);
    }
}

/**
 * Lightweight single-shot process + window-handle enumeration using PowerShell (tasklist fallback).
 */
function enumerateProcesses(): Promise<{ success: boolean; entries: ProcessEntry[]; error?: string }> {
    return new Promise((resolve) => {
        const psScript = 'Get-Process | ForEach-Object { "$($_.ProcessName)|$($_.Id)|$($_.MainWindowHandle)|$($_.MainWindowTitle)" }';
        const child = execFile('powershell.exe', ['-NoProfile', '-Command', psScript], { timeout: 3500, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
            if (activeScanChild === child) activeScanChild = null;
            if (!err && stdout) {
                const entries: ProcessEntry[] = [];
                for (const rawLine of stdout.split(/\r?\n/)) {
                    const line = rawLine.trim();
                    if (!line) continue;
                    const parts = line.split('|');
                    const name = (parts[0] || '').trim().toLowerCase();
                    const pid = Number(parts[1] || 0);
                    const hwnd = (parts[2] || '0').trim();
                    const title = parts.slice(3).join('|').trim();
                    if (name) {
                        entries.push({ name, pid, hwnd, title });
                    }
                }
                resolve({ success: true, entries });
                return;
            }

            // Fallback to tasklist
            const fbChild = exec('tasklist /fo csv /nh', { timeout: 3000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err2, stdout2) => {
                if (activeScanChild === fbChild) activeScanChild = null;
                if (err2 || !stdout2) {
                    resolve({ success: false, entries: [], error: 'Failed to enumerate running processes.' });
                    return;
                }
                const entries: ProcessEntry[] = [];
                for (const rawLine of stdout2.split(/\r?\n/)) {
                    const cols = rawLine.split('","');
                    if (cols.length >= 2) {
                        const exe = cols[0].replace(/^"/, '').replace(/\.exe$/i, '').trim().toLowerCase();
                        const pid = Number(cols[1].replace(/"/g, '').trim() || 0);
                        if (exe) entries.push({ name: exe, pid, hwnd: '0', title: '' });
                    }
                }
                resolve({ success: true, entries });
            });
            activeScanChild = fbChild;
        });
        activeScanChild = child;
    });
}

function terminateCopilotPids(pids: number[]) {
    const uniquePids = Array.from(new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0)));
    if (uniquePids.length === 0) return;
    // Strictly terminates only verified Copilot PIDs previously matched against COPILOT_PROCESS_NAMES
    const idList = uniquePids.join(',');
    execFile('powershell.exe', ['-NoProfile', '-Command', `Stop-Process -Id ${idList} -Force -ErrorAction SilentlyContinue`], {
        timeout: 2500,
        windowsHide: true,
    });
}

async function runActiveExamMonitorTick() {
    if (!isExamActive || isScanInFlight) return;
    isScanInFlight = true;

    try {
        const res = await enumerateProcesses();
        if (!isExamActive) return;

        if (!res.success) {
            emitSecurityEvent({
                eventType: 'SECURITY_MONITOR_ERROR',
                severity: 'HIGH',
                description: res.error || 'Background process scanner failed during examination.',
                dedupeKey: 'SECURITY_MONITOR_ERROR',
                cooldownMs: 30_000,
            });
            return;
        }

        // 1. Standard prohibited apps (browsers, AI apps, IDEs, comms, remote desktop)
        const runningStandard = new Set<string>();
        for (const entry of res.entries) {
            if (BLOCKED_STANDARD_NAMES.includes(entry.name)) {
                runningStandard.add(entry.name);
            }
        }

        for (const appName of runningStandard) {
            const isNewlyStarted = !baselineStandardApps.has(appName);
            emitSecurityEvent({
                eventType: isNewlyStarted ? 'PROHIBITED_PROCESS_STARTED' : 'PROHIBITED_APPLICATION_DETECTED',
                severity: 'HIGH',
                description: isNewlyStarted
                    ? `Prohibited application "${appName}" was launched during the examination.`
                    : `Prohibited application "${appName}" detected running during the examination.`,
                dedupeKey: `proc:${appName}`,
                cooldownMs: 25_000,
                metadata: { processName: appName, newlyLaunched: isNewlyStarted },
            });
        }
        baselineStandardApps = runningStandard;

        // 2. Microsoft Copilot detection (visible window OR newly launched copilotapphost/copilotapp)
        const visibleOrNewCopilot: ProcessEntry[] = [];
        for (const entry of res.entries) {
            if (!COPILOT_PROCESS_NAMES.has(entry.name)) continue;
            const hasVisibleWindow = entry.hwnd !== '0' && entry.hwnd !== '';
            const isNewHostProcess = entry.name === 'copilotapphost' && entry.pid > 0 && !baselineCopilotPids.has(entry.pid);
            if (hasVisibleWindow || isNewHostProcess) {
                visibleOrNewCopilot.push(entry);
            }
        }

        if (visibleOrNewCopilot.length > 0) {
            const pidsToKill = visibleOrNewCopilot.map(e => e.pid);
            terminateCopilotPids(pidsToKill);
            emitSecurityEvent({
                eventType: 'COPILOT_PROCESS_DETECTED',
                severity: 'HIGH',
                description: `Microsoft Copilot (${visibleOrNewCopilot.map(e => e.name).join(', ')}) opened during the examination and was closed.`,
                dedupeKey: 'COPILOT_PROCESS_DETECTED',
                cooldownMs: 10_000,
                metadata: {
                    processes: visibleOrNewCopilot.map(e => ({ name: e.name, pid: e.pid, title: e.title })),
                },
            });
        }
    } finally {
        isScanInFlight = false;
    }
}

function startActiveSecurityMonitoring() {
    stopActiveSecurityMonitoring();

    // Capture baseline Copilot PIDs so idle Windows 11 tray processes don't cause false alarms
    enumerateProcesses().then(res => {
        if (!res.success) return;
        baselineStandardApps = new Set(
            res.entries.map(e => e.name).filter(n => BLOCKED_STANDARD_NAMES.includes(n))
        );
        baselineCopilotPids = new Set(
            res.entries.filter(e => COPILOT_PROCESS_NAMES.has(e.name) && e.pid > 0).map(e => e.pid)
        );
    }).catch(() => {});

    // Run lightweight periodic scan every 5 seconds (strictly non-overlapping)
    monitorInterval = setInterval(() => {
        runActiveExamMonitorTick().catch(err => {
            console.error('[SECURITY_MONITOR] Tick error:', err);
        });
    }, 5000);
}

function stopActiveSecurityMonitoring() {
    if (monitorInterval) {
        clearInterval(monitorInterval);
        monitorInterval = null;
    }
    if (activeScanChild) {
        try {
            activeScanChild.kill();
        } catch {}
        activeScanChild = null;
    }
    isScanInFlight = false;
}

function createWindow() {
    Menu.setApplicationMenu(null);

    mainWindow = new BrowserWindow({
        icon: path.join(__dirname, '../dist/logo.png'),
        fullscreen: true,
        kiosk: true,          // TRUE kiosk: hides taskbar chrome at OS level
        skipTaskbar: true,
        frame: false,
        thickFrame: false,
        resizable: false,
        movable: false,
        maximizable: false,
        minimizable: false,
        autoHideMenuBar: true,
        alwaysOnTop: true,
        title: 'EW SHIKEN - Student',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            devTools: false,
        },
    });

    // Also hide taskbar via Win32 API as extra layer
    hideTaskbar();

    // Block DevTools
    mainWindow.webContents.on('devtools-opened', () => {
        mainWindow?.webContents.closeDevTools();
        emitSecurityEvent({
            eventType: 'LOCKDOWN_VIOLATION',
            severity: 'HIGH',
            description: 'Attempted to open developer tools during examination.',
            dedupeKey: 'devtools_opened',
            cooldownMs: 3000,
        });
    });

    // Block right-click context menu
    mainWindow.webContents.on('context-menu', (e) => {
        e.preventDefault();
    });

    // Catch Alt+Space / F11 / F12 / Ctrl shortcuts at webContents level as defense-in-depth
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (!isExamActive) return;
        const key = (input.key || '').toLowerCase();
        if (input.alt && (key === ' ' || key === 'spacebar')) {
            event.preventDefault();
            emitSecurityEvent({
                eventType: 'COPILOT_LAUNCH_ATTEMPT',
                severity: 'HIGH',
                description: 'Blocked Alt+Space (Copilot voice box shortcut) during examination.',
                dedupeKey: 'shortcut:Alt+Space',
                cooldownMs: 1500,
                metadata: { shortcut: 'Alt+Space' },
            });
        } else if (key === 'f23') {
            event.preventDefault();
            emitSecurityEvent({
                eventType: 'COPILOT_LAUNCH_ATTEMPT',
                severity: 'HIGH',
                description: 'Blocked Copilot hardware key (F23) during examination.',
                dedupeKey: 'shortcut:F23',
                cooldownMs: 1500,
                metadata: { shortcut: 'F23' },
            });
        }
    });

    // Prevent navigation away from app
    mainWindow.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith('http://localhost:5174') && !url.startsWith('file://')) {
            e.preventDefault();
        }
    });

    // Fullscreen / window-state exit guards
    mainWindow.on('leave-full-screen', () => {
        restoreLockdownWindow('FULLSCREEN_EXIT_ATTEMPT', 'Student attempted to exit fullscreen mode.');
    });
    mainWindow.on('minimize', () => {
        restoreLockdownWindow('FULLSCREEN_EXIT_ATTEMPT', 'Student attempted to minimize the examination window.');
    });
    mainWindow.on('unmaximize', () => {
        restoreLockdownWindow('FULLSCREEN_EXIT_ATTEMPT', 'Student attempted to unmaximize the examination window.');
    });

    // Block close attempts during exam
    mainWindow.on('close', (e) => {
        if (isExamActive) {
            e.preventDefault();
            emitSecurityEvent({
                eventType: 'LOCKDOWN_VIOLATION',
                severity: 'MEDIUM',
                description: 'Student attempted to close the locked examination window.',
                dedupeKey: 'close_attempt',
                cooldownMs: 2500,
            });
        } else {
            showTaskbar();
        }
    });

    // Handle load failures gracefully to prevent white screens
    mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
        console.error(`[Electron] Page failed to load: ${errorDescription} (${errorCode}) at ${validatedURL}`);
        if (app.isPackaged && mainWindow && !mainWindow.isDestroyed()) {
            setTimeout(() => {
                mainWindow?.loadFile(path.join(__dirname, '../dist/index.html'));
            }, 1000);
        }
    });

    // Handle render process crash / unresponsiveness
    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        console.error(`[Electron] Render process gone: reason=${details.reason}, exitCode=${details.exitCode}`);
        if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.reload();
        }
    });

    if (app.isPackaged) {
        mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
    } else {
        mainWindow.loadURL('http://localhost:5174');
    }
}

app.whenReady().then(() => {
    createWindow();

    // Register ALL blocking shortcuts immediately on launch
    registerBlockedShortcuts();

    // Re-register on focus (Windows can drop global shortcuts)
    app.on('browser-window-focus', () => {
        registerBlockedShortcuts();
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setAlwaysOnTop(true, 'screen-saver');
            mainWindow.focus();
        }
    });

    // Focus lost → refocus immediately and report deduplicated alert
    app.on('browser-window-blur', () => {
        setTimeout(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.setAlwaysOnTop(true, 'screen-saver');
                mainWindow.focus();
            }
        }, 80);
        if (isExamActive) {
            emitSecurityEvent({
                eventType: 'WINDOW_FOCUS_LOST',
                severity: 'LOW',
                description: 'Examination window lost focus to another window or OS overlay.',
                dedupeKey: 'WINDOW_FOCUS_LOST',
                cooldownMs: 4000,
            });
        }
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

// Restore taskbar and wait briefly for renderer auto-submit when quitting during an active exam
app.on('before-quit', (e) => {
    stopActiveSecurityMonitoring();

    if (!isExamActive || quitSubmitted) {
        if (quitFallbackTimer) {
            clearTimeout(quitFallbackTimer);
            quitFallbackTimer = null;
        }
        showTaskbar();
        globalShortcut.unregisterAll();
        return;
    }

    e.preventDefault();
    if (quitInProgress) return;
    quitInProgress = true;

    const finalizeQuit = () => {
        if (quitFallbackTimer) {
            clearTimeout(quitFallbackTimer);
            quitFallbackTimer = null;
        }
        quitSubmitted = true;
        isExamActive = false;
        showTaskbar();
        globalShortcut.unregisterAll();
        app.quit();
    };

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('before-quit');
        // Bounded safety timeout so OS shutdown or network outage never causes an infinite quit loop
        quitFallbackTimer = setTimeout(finalizeQuit, 6500);
    } else {
        finalizeQuit();
    }
});

ipcMain.on('before-quit-done', () => {
    if (quitFallbackTimer) {
        clearTimeout(quitFallbackTimer);
        quitFallbackTimer = null;
    }
    quitSubmitted = true;
    isExamActive = false;
    quitInProgress = false;
    stopActiveSecurityMonitoring();
    showTaskbar();
    globalShortcut.unregisterAll();
    app.quit();
});

app.on('window-all-closed', () => {
    stopActiveSecurityMonitoring();
    showTaskbar();
    if (process.platform !== 'darwin') app.quit();
});

// ─── IPC: Quit app (only allowed before exam starts) ─────────────────────────
ipcMain.on('quit-app', () => {
    if (!isExamActive) {
        stopActiveSecurityMonitoring();
        showTaskbar();
        globalShortcut.unregisterAll();
        app.exit(0);
    }
});

// ─── IPC: Get App Version ────────────────────────────────────────────────────
ipcMain.handle('get-app-version', () => {
    const v = app.getVersion();
    return v.endsWith('.0') ? v.slice(0, -2) : v;
});
ipcMain.on('get-app-version-sync', (event) => {
    const v = app.getVersion();
    event.returnValue = v.endsWith('.0') ? v.slice(0, -2) : v;
});

// ─── IPC: Scan running processes for blocked apps (Pre-exam Check) ────────────
ipcMain.handle('scan-processes', async () => {
    const res = await enumerateProcesses();
    if (!res.success) {
        return {
            success: false,
            error: 'Failed to scan background processes. Please contact invigilator.',
            blocked: [],
        };
    }

    const blockedSet = new Set<string>();
    for (const entry of res.entries) {
        if (BLOCKED_STANDARD_NAMES.includes(entry.name)) {
            blockedSet.add(entry.name);
        } else if (COPILOT_PROCESS_NAMES.has(entry.name)) {
            // Only block Copilot on pre-check if its window/voice UI is actively open
            if (entry.hwnd !== '0' && entry.hwnd !== '') {
                blockedSet.add('copilotapp');
            }
        }
    }

    return { success: true, blocked: Array.from(blockedSet) };
});

// ─── IPC: Start exam lockdown ────────────────────────────────────────────────
ipcMain.on('start-exam-lockdown', () => {
    isExamActive = true;
    quitSubmitted = false;
    quitInProgress = false;
    lastEventAtByKey.clear();

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setKiosk(true);
        mainWindow.setFullScreen(true);
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.setClosable(false);
        registerBlockedShortcuts();
        hideTaskbar();
    }

    startActiveSecurityMonitoring();
});

// ─── IPC: End exam lockdown ───────────────────────────────────────────────────
ipcMain.on('end-exam-lockdown', () => {
    isExamActive = false;
    stopActiveSecurityMonitoring();

    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setAlwaysOnTop(false);
        mainWindow.setClosable(true);
    }
    showTaskbar();
    globalShortcut.unregisterAll();
});

// ─── IPC: Log violation from renderer ────────────────────────────────────────
ipcMain.on('log-violation', (_event, violationType: string) => {
    console.log(`[VIOLATION] ${new Date().toISOString()} - ${violationType}`);
    emitSecurityEvent({
        eventType: 'LOCKDOWN_VIOLATION',
        severity: 'MEDIUM',
        description: `Security violation reported: ${violationType}`,
        dedupeKey: `renderer:${violationType}`,
        cooldownMs: 3000,
    });
});

// ─── Blocked shortcuts ────────────────────────────────────────────────────────
function registerBlockedShortcuts() {
    const copilotShortcuts = new Set(['Alt+Space', 'Super+C', 'F23', 'Shift+Super+F23']);
    const shortcuts = [
        // Clipboard / editing
        'CommandOrControl+C', 'CommandOrControl+V', 'CommandOrControl+X',
        'CommandOrControl+A', 'CommandOrControl+Z',
        // DevTools / refresh
        'CommandOrControl+Shift+I', 'CommandOrControl+R', 'CommandOrControl+Shift+R',
        'CommandOrControl+F5', 'F12', 'F5', 'F11',
        // New window / tab
        'CommandOrControl+N', 'CommandOrControl+T', 'CommandOrControl+W',
        // System & task switching
        'Alt+F4',
        'Alt+Tab',
        'Alt+Escape',
        'CommandOrControl+Escape',
        // Windows key combos
        'Super+D',        // Show desktop
        'Super+L',        // Lock screen
        'Super+Tab',      // Task view
        'Super+E',        // File explorer
        'Super+R',        // Run dialog
        'Super+S',        // Search
        'Super+I',        // Settings
        'Super+M',        // Minimize all
        'Super+P',        // Projection
        'Super+H',        // Windows Voice Typing
        // Copilot & AI voice box shortcuts
        'Alt+Space',      // Windows 11 Copilot Quick View / Voice Box
        'Super+C',        // Windows Copilot shortcut
        'F23',            // Dedicated Copilot key
        'Shift+Super+F23',
        'CommandOrControl+Shift+C',
        // Virtual desktop switching
        'CommandOrControl+Super+Left',
        'CommandOrControl+Super+Right',
        'CommandOrControl+Super+D',
        'CommandOrControl+Super+F4',
        // Task manager
        'CommandOrControl+Shift+Escape',
        'CommandOrControl+Alt+Delete',
        // Screenshot
        'Super+Shift+S', 'PrintScreen',
    ];

    const unregistered: string[] = [];
    shortcuts.forEach(sc => {
        try {
            if (!globalShortcut.isRegistered(sc)) {
                const ok = globalShortcut.register(sc, () => {
                    if (!isExamActive) return;
                    const isCopilot = copilotShortcuts.has(sc);
                    emitSecurityEvent({
                        eventType: isCopilot ? 'COPILOT_LAUNCH_ATTEMPT' : 'PROHIBITED_SHORTCUT_ATTEMPT',
                        severity: isCopilot ? 'HIGH' : 'MEDIUM',
                        description: isCopilot
                            ? `Blocked Copilot activation shortcut (${sc}) during examination.`
                            : `Blocked prohibited keyboard shortcut (${sc}) during examination.`,
                        dedupeKey: `shortcut:${sc}`,
                        cooldownMs: 1500,
                        metadata: { shortcut: sc },
                    });
                });
                if (!ok) unregistered.push(sc);
            }
        } catch {
            unregistered.push(sc);
        }
    });
    unregisteredShortcuts = unregistered;
    if (unregisteredShortcuts.length > 0) {
        console.log('[Electron] OS-reserved shortcuts not interceptable via globalShortcut:', unregisteredShortcuts.join(', '));
    }
}

// Global uncaught exception protection
process.on('uncaughtException', (error) => {
    console.error('[Electron] Uncaught main process exception:', error);
});

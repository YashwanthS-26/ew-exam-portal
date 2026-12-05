import { app, BrowserWindow, ipcMain, globalShortcut, Menu, screen } from 'electron';
import * as path from 'path';
import { exec, execSync } from 'child_process';

let mainWindow: BrowserWindow | null = null;
let isExamActive = false;
let taskbarHidden = false;
let quitSubmitted = false;
let quitInProgress = false;
let quitFallbackTimer: ReturnType<typeof setTimeout> | null = null;

// Blocked processes
const BLOCKED_PROCESSES = [
    'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe',
    'ChatGPT.exe', 'Claude.exe', 'Gemini.exe',
    'Code.exe', 'Cursor.exe', 'windsurf.exe', 'Windsurf.exe',
    'Discord.exe', 'Telegram.exe', 'WhatsApp.exe',
    'AnyDesk.exe', 'TeamViewer.exe', 'TeamViewer_Service.exe',
];

// PowerShell snippet to hide/show Windows taskbar using Win32 API
function hideTaskbar() {
    if (taskbarHidden) return;
    try {
        execSync(`powershell -NoProfile -Command "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WinBar{[DllImport(\\"user32.dll\\")]public static extern IntPtr FindWindow(string a,string b);[DllImport(\\"user32.dll\\")]public static extern bool ShowWindow(IntPtr h,int n);}' -ErrorAction SilentlyContinue; [WinBar]::ShowWindow([WinBar]::FindWindow('Shell_TrayWnd',$null),0)"`, { timeout: 3000, windowsHide: true });
        taskbarHidden = true;
    } catch (e) {
        console.error("Failed to hide taskbar:", e);
    }
}

function showTaskbar() {
    if (!taskbarHidden) return;
    try {
        execSync(`powershell -NoProfile -Command "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class WinBar{[DllImport(\\"user32.dll\\")]public static extern IntPtr FindWindow(string a,string b);[DllImport(\\"user32.dll\\")]public static extern bool ShowWindow(IntPtr h,int n);}' -ErrorAction SilentlyContinue; [WinBar]::ShowWindow([WinBar]::FindWindow('Shell_TrayWnd',$null),1)"`, { timeout: 3000, windowsHide: true });
        taskbarHidden = false;
    } catch (e) {
        console.error("Failed to show taskbar:", e);
    }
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
    });

    // Block right-click context menu
    mainWindow.webContents.on('context-menu', (e) => {
        e.preventDefault();
    });

    // Prevent navigation away from app
    mainWindow.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith('http://localhost:5174') && !url.startsWith('file://')) {
            e.preventDefault();
        }
    });

    // Block close attempts during exam
    mainWindow.on('close', (e) => {
        if (isExamActive) {
            e.preventDefault();
            mainWindow?.webContents.send('exam-violation', 'close_attempt');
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
        // Force window back on top
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setAlwaysOnTop(true, 'screen-saver');
            mainWindow.focus();
        }
    });

    // Focus lost → refocus immediately
    app.on('browser-window-blur', () => {
        setTimeout(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.setAlwaysOnTop(true, 'screen-saver');
                mainWindow.focus();
            }
        }, 80);
        if (isExamActive) {
            mainWindow?.webContents.send('exam-violation', 'focus_lost');
        }
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

// Restore taskbar and wait briefly for renderer auto-submit when quitting during an active exam
app.on('before-quit', (e) => {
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
    showTaskbar();
    globalShortcut.unregisterAll();
    app.quit();
});

app.on('window-all-closed', () => {
    showTaskbar();
    if (process.platform !== 'darwin') app.quit();
});

// ─── IPC: Quit app (only allowed before exam starts) ─────────────────────────
ipcMain.on('quit-app', () => {
    if (!isExamActive) {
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

// ─── IPC: Scan running processes for blocked apps ─────────────────────────────
ipcMain.handle('scan-processes', async () => {
    return new Promise((resolve) => {
        // Try PowerShell first (more robust on modern Windows)
        exec('powershell -NoProfile -Command "Get-Process | Select-Object -ExpandProperty Name"', (err, stdout) => {
            if (!err && stdout) {
                const running = stdout.toLowerCase().split('\n').map(l => l.trim());
                const blocked = BLOCKED_PROCESSES
                    .map(p => p.replace('.exe', '').toLowerCase())
                    .filter(p => running.includes(p));
                
                resolve({ success: true, blocked });
                return;
            }

            // Fallback to tasklist if PS fails
            exec('tasklist /fo csv /nh', (err2, stdout2) => {
                if (err2) {
                    // Both failed - return error so frontend can block
                    resolve({ success: false, error: 'Failed to scan background processes. Please contact invigilator.', blocked: [] });
                    return;
                }
                const lines = stdout2.toLowerCase();
                const blocked = BLOCKED_PROCESSES
                    .map(p => p.toLowerCase())
                    .filter(p => lines.includes(p))
                    .map(p => p.replace('.exe', ''));
                resolve({ success: true, blocked });
            });
        });
    });
});

// ─── IPC: Start exam lockdown ────────────────────────────────────────────────
ipcMain.on('start-exam-lockdown', () => {
    isExamActive = true;
    if (mainWindow) {
        mainWindow.setKiosk(true);
        mainWindow.setAlwaysOnTop(true, 'screen-saver');
        mainWindow.setClosable(false);
        registerBlockedShortcuts();
        hideTaskbar();
    }
});

// ─── IPC: End exam lockdown ───────────────────────────────────────────────────
ipcMain.on('end-exam-lockdown', () => {
    isExamActive = false;
    if (mainWindow) {
        mainWindow.setAlwaysOnTop(false);
        mainWindow.setClosable(true);
    }
    showTaskbar();
    globalShortcut.unregisterAll();
});

// ─── IPC: Log violation from renderer ────────────────────────────────────────
ipcMain.on('log-violation', (_event, violationType: string) => {
    console.log(`[VIOLATION] ${new Date().toISOString()} - ${violationType}`);
    mainWindow?.webContents.send('exam-violation', violationType);
});

// ─── Blocked shortcuts ────────────────────────────────────────────────────────
function registerBlockedShortcuts() {
    const shortcuts = [
        // Clipboard / editing
        'CommandOrControl+C', 'CommandOrControl+V', 'CommandOrControl+X',
        'CommandOrControl+A', 'CommandOrControl+Z',
        // DevTools / refresh
        'CommandOrControl+Shift+I', 'CommandOrControl+R', 'CommandOrControl+Shift+R',
        'CommandOrControl+F5', 'F12', 'F5', 'F11',
        // New window / tab
        'CommandOrControl+N', 'CommandOrControl+T', 'CommandOrControl+W',
        // System
        'Alt+F4',
        'Alt+Tab',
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
        // Virtual desktop switching (3-finger swipe maps to these)
        'CommandOrControl+Super+Left',
        'CommandOrControl+Super+Right',
        'CommandOrControl+Super+D',   // New virtual desktop
        'CommandOrControl+Super+F4',  // Close virtual desktop
        // Task manager
        'CommandOrControl+Shift+Escape',
        'CommandOrControl+Alt+Delete',
        // Screenshot
        'Super+Shift+S', 'PrintScreen',
    ];

    shortcuts.forEach(sc => {
        try {
            if (!globalShortcut.isRegistered(sc)) {
                globalShortcut.register(sc, () => {
                    if (isExamActive) {
                        mainWindow?.webContents.send('exam-violation', `blocked_shortcut:${sc}`);
                    }
                    // Regardless of exam state, block the shortcut (return nothing)
                });
            }
        } catch (_) { /* Some shortcuts may not register on all OSes */ }
    });
}

// Global uncaught exception protection
process.on('uncaughtException', (error) => {
    console.error('[Electron] Uncaught main process exception:', error);
});

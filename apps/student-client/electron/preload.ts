import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
    // App version
    getAppVersion: () => ipcRenderer.invoke('get-app-version'),
    appVersion: ipcRenderer.sendSync('get-app-version-sync'),

    // Process scanning
    scanProcesses: () => ipcRenderer.invoke('scan-processes'),

    // Quit app (only before exam)
    quitApp: () => ipcRenderer.send('quit-app'),

    // Exam lockdown control
    startLockdown: () => ipcRenderer.send('start-exam-lockdown'),
    endLockdown: () => ipcRenderer.send('end-exam-lockdown'),

    // Log a violation from renderer
    logViolation: (violationType: string) => ipcRenderer.send('log-violation', violationType),

    // Listen for structured security events from main process
    onSecurityEvent: (callback: (event: any) => void) => {
        ipcRenderer.on('exam-security-event', (_event, payload) => callback(payload));
    },
    removeSecurityEventListener: () => {
        ipcRenderer.removeAllListeners('exam-security-event');
    },

    // Listen for violations from main process (legacy compatibility)
    onExamViolation: (callback: (violation: string) => void) => {
        ipcRenderer.on('exam-violation', (_event, violation) => callback(violation));
    },

    // Remove violation listener
    removeViolationListener: () => {
        ipcRenderer.removeAllListeners('exam-violation');
    },

    // Listen for before-quit event (so renderer can auto-submit exam)
    onBeforeQuit: (callback: () => void) => {
        ipcRenderer.on('before-quit', () => callback());
    },
    notifyBeforeQuitDone: () => {
        ipcRenderer.send('before-quit-done');
    },
    removeBeforeQuitListener: () => {
        ipcRenderer.removeAllListeners('before-quit');
    },
});


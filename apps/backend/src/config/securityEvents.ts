export type SecuritySeverity = 'LOW' | 'MEDIUM' | 'HIGH';

export const ALLOWED_SECURITY_EVENT_TYPES = [
    'FULLSCREEN_EXIT_ATTEMPT',
    'WINDOW_FOCUS_LOST',
    'TAB_SWITCH_ATTEMPT',
    'PROHIBITED_SHORTCUT_ATTEMPT',
    'PROHIBITED_APPLICATION_DETECTED',
    'PROHIBITED_PROCESS_STARTED',
    'COPILOT_LAUNCH_ATTEMPT',
    'COPILOT_PROCESS_DETECTED',
    'LOCKDOWN_VIOLATION',
    'SECURITY_MONITOR_ERROR',
] as const;

export type SecurityEventType = (typeof ALLOWED_SECURITY_EVENT_TYPES)[number];

export const SECURITY_EVENT_TYPE_SET = new Set<string>(ALLOWED_SECURITY_EVENT_TYPES);
export const ALLOWED_SEVERITY_SET = new Set<string>(['LOW', 'MEDIUM', 'HIGH']);

/**
 * Centralized severity mapping by security event type.
 * Window focus loss is LOW by default so isolated focus hiccups aren't treated as confirmed cheating.
 */
export const DEFAULT_EVENT_SEVERITY: Record<SecurityEventType, SecuritySeverity> = {
    WINDOW_FOCUS_LOST: 'LOW',
    FULLSCREEN_EXIT_ATTEMPT: 'MEDIUM',
    TAB_SWITCH_ATTEMPT: 'MEDIUM',
    PROHIBITED_SHORTCUT_ATTEMPT: 'MEDIUM',
    LOCKDOWN_VIOLATION: 'MEDIUM',
    PROHIBITED_APPLICATION_DETECTED: 'HIGH',
    PROHIBITED_PROCESS_STARTED: 'HIGH',
    COPILOT_LAUNCH_ATTEMPT: 'HIGH',
    COPILOT_PROCESS_DETECTED: 'HIGH',
    SECURITY_MONITOR_ERROR: 'HIGH',
};

export const EVENT_DEFAULT_DESCRIPTIONS: Record<SecurityEventType, string> = {
    FULLSCREEN_EXIT_ATTEMPT: 'Student attempted to leave fullscreen or resize the examination window.',
    WINDOW_FOCUS_LOST: 'Examination window lost focus.',
    TAB_SWITCH_ATTEMPT: 'Student attempted to switch away from the examination window.',
    PROHIBITED_SHORTCUT_ATTEMPT: 'Student pressed a restricted keyboard shortcut.',
    PROHIBITED_APPLICATION_DETECTED: 'Prohibited application detected running during the examination.',
    PROHIBITED_PROCESS_STARTED: 'Prohibited application was launched during the examination.',
    COPILOT_LAUNCH_ATTEMPT: 'Student attempted to open Microsoft Copilot or its voice box.',
    COPILOT_PROCESS_DETECTED: 'Microsoft Copilot interface/process was detected during the examination.',
    LOCKDOWN_VIOLATION: 'Student attempted an action restricted by exam lockdown.',
    SECURITY_MONITOR_ERROR: 'Security monitoring component encountered an error.',
};

export function resolveEventSeverity(eventType: SecurityEventType, requested?: unknown): SecuritySeverity {
    const defaultSev = DEFAULT_EVENT_SEVERITY[eventType] || 'MEDIUM';
    if (typeof requested === 'string') {
        const upper = requested.trim().toUpperCase();
        // Allow elevating or matching within valid severities while preserving floor for HIGH events
        if (defaultSev === 'HIGH') return 'HIGH';
        if (ALLOWED_SEVERITY_SET.has(upper)) return upper as SecuritySeverity;
    }
    return defaultSev;
}

import { Request, Response } from 'express';
import * as crypto from 'crypto';
import { supabase } from '../config/supabase';
import {
    EVENT_DEFAULT_DESCRIPTIONS,
    SECURITY_EVENT_TYPE_SET,
    SecurityEventType,
    SecuritySeverity,
    resolveEventSeverity,
} from '../config/securityEvents';
import { emitSecurityAlertAckToMonitor, emitSecurityAlertToMonitor } from '../socket';

export interface SecurityAlertDTO {
    id: string;
    eventId: string;
    examId: string;
    attemptId: string;
    studentName: string;
    rollNumber: string;
    eventType: SecurityEventType;
    severity: SecuritySeverity;
    description: string;
    detectedAt: string;
    receivedAt: string;
    acknowledgedAt: string | null;
    acknowledgedBy: string | null;
    metadata?: Record<string, any> | null;
}

export interface IncomingSecurityEventPayload {
    eventId?: string;
    attemptId?: string;
    examId?: string;
    eventType?: string;
    severity?: string;
    description?: string;
    detectedAt?: string;
    metadata?: Record<string, any>;
}

const LEGACY_EVENT_MAP: Record<string, SecurityEventType> = {
    focus_lost: 'WINDOW_FOCUS_LOST',
    close_attempt: 'LOCKDOWN_VIOLATION',
    fullscreen_exit: 'FULLSCREEN_EXIT_ATTEMPT',
    tab_switch: 'TAB_SWITCH_ATTEMPT',
};

function normalizeEventType(raw: unknown): SecurityEventType | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed in LEGACY_EVENT_MAP) return LEGACY_EVENT_MAP[trimmed];
    if (trimmed.startsWith('blocked_shortcut:')) return 'PROHIBITED_SHORTCUT_ATTEMPT';
    const upper = trimmed.toUpperCase();
    if (SECURITY_EVENT_TYPE_SET.has(upper)) return upper as SecurityEventType;
    return null;
}

function sanitizeMetadata(raw: unknown): Record<string, any> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: Record<string, any> = {};
    const entries = Object.entries(raw as Record<string, unknown>).slice(0, 10);
    for (const [k, v] of entries) {
        const key = String(k).slice(0, 48);
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            out[key] = typeof v === 'string' ? v.slice(0, 200) : v;
        } else if (Array.isArray(v)) {
            out[key] = v.slice(0, 15).map(item => String(item).slice(0, 80));
        }
    }
    return Object.keys(out).length > 0 ? out : null;
}

function normalizeDetectedAt(raw: unknown, fallbackISO: string): string {
    if (typeof raw === 'string' && raw.trim()) {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) {
            // Clamp unreasonable client clock skew (>24h in future) cleanly to server receipt time
            if (parsed.getTime() <= Date.now() + 5 * 60_000) {
                return parsed.toISOString();
            }
        }
    }
    return fallbackISO;
}

function mapViolationRowToDTO(
    row: any,
    studentInfo?: { student_name?: string; roll_number?: string }
): SecurityAlertDTO {
    const type = normalizeEventType(row.violation_type) || 'LOCKDOWN_VIOLATION';
    const sev = resolveEventSeverity(type, row.severity || row.metadata?.severity);
    return {
        id: row.id,
        eventId: row.event_id || row.id,
        examId: row.exam_id || row.metadata?.examId || '',
        attemptId: row.attempt_id,
        studentName: studentInfo?.student_name || 'Student',
        rollNumber: studentInfo?.roll_number || '—',
        eventType: type,
        severity: sev,
        description: row.description || EVENT_DEFAULT_DESCRIPTIONS[type],
        detectedAt: row.detected_at || row.timestamp || row.received_at || new Date().toISOString(),
        receivedAt: row.received_at || row.timestamp || new Date().toISOString(),
        acknowledgedAt: row.acknowledged_at || null,
        acknowledgedBy: row.acknowledged_by || null,
        metadata: row.metadata || null,
    };
}

/**
 * Validates, deduplicates, persists, and broadcasts a student security event to authorized exam monitors.
 */
export async function recordSecurityEvent(params: {
    attemptId: string;
    boundExamId?: string;
    payload: IncomingSecurityEventPayload;
}): Promise<{
    ok: boolean;
    status?: number;
    error?: string;
    duplicate?: boolean;
    ignored?: boolean;
    eventId?: string;
    alert?: SecurityAlertDTO;
}> {
    const attemptId = String(params.attemptId || '').trim();
    if (!attemptId) {
        return { ok: false, status: 400, error: 'Missing attemptId' };
    }

    const eventType = normalizeEventType(params.payload?.eventType);
    if (!eventType) {
        return { ok: false, status: 400, error: 'Invalid security eventType' };
    }

    // Derive student and exam identity authoritatively from DB
    const { data: attempt, error: attErr } = await supabase
        .from('student_attempts')
        .select('id, exam_id, student_name, roll_number, status')
        .eq('id', attemptId)
        .maybeSingle();

    if (attErr || !attempt) {
        return { ok: false, status: 404, error: 'Attempt not found' };
    }

    if (params.boundExamId && attempt.exam_id !== params.boundExamId) {
        return { ok: false, status: 403, error: 'Attempt does not belong to this examination' };
    }

    if (['SUBMITTED', 'FORCE_SUBMITTED', 'AUTO_SUBMITTED', 'ENDED_BY_ADMIN'].includes(attempt.status)) {
        return { ok: true, ignored: true, eventId: params.payload?.eventId };
    }

    const eventId =
        typeof params.payload?.eventId === 'string' && params.payload.eventId.trim().length > 0
            ? params.payload.eventId.trim().slice(0, 128)
            : crypto.randomUUID();

    const severity = resolveEventSeverity(eventType, params.payload?.severity);
    const description =
        typeof params.payload?.description === 'string' && params.payload.description.trim().length > 0
            ? params.payload.description.trim().slice(0, 500)
            : EVENT_DEFAULT_DESCRIPTIONS[eventType];

    const receivedAt = new Date().toISOString();
    const detectedAt = normalizeDetectedAt(params.payload?.detectedAt, receivedAt);
    const metadata = sanitizeMetadata(params.payload?.metadata);

    const insertRow: Record<string, any> = {
        attempt_id: attempt.id,
        exam_id: attempt.exam_id,
        event_id: eventId,
        violation_type: eventType,
        severity,
        description,
        timestamp: detectedAt,
        detected_at: detectedAt,
        received_at: receivedAt,
        metadata: metadata ? { ...metadata, severity, examId: attempt.exam_id } : { severity, examId: attempt.exam_id },
    };

    let { data: inserted, error: insErr } = await supabase
        .from('violations')
        .insert(insertRow)
        .select('*')
        .single();

    // Idempotent handling on duplicate event_id (reconnect / retry replay)
    if (insErr && insErr.code === '23505') {
        const { data: existing } = await supabase
            .from('violations')
            .select('*')
            .eq('event_id', eventId)
            .maybeSingle();

        return {
            ok: true,
            duplicate: true,
            eventId,
            alert: existing ? mapViolationRowToDTO(existing, attempt) : undefined,
        };
    }

    // Graceful fallback if migration 009 columns have not been applied yet
    if (insErr && insErr.code === '42703') {
        const legacyRow = {
            attempt_id: attempt.id,
            violation_type: eventType,
            description,
            timestamp: detectedAt,
            metadata: { ...(metadata || {}), severity, examId: attempt.exam_id, eventId },
        };
        const retry = await supabase
            .from('violations')
            .insert(legacyRow)
            .select('*')
            .single();
        inserted = retry.data;
        insErr = retry.error;
    }

    if (insErr || !inserted) {
        console.error('[SECURITY_EVENT] DB insert failed:', insErr);
        return { ok: false, status: 500, error: 'Failed to persist security event' };
    }

    const alert = mapViolationRowToDTO(inserted, attempt);
    emitSecurityAlertToMonitor(attempt.exam_id, alert);

    return { ok: true, eventId, alert };
}

/**
 * HTTP fallback endpoint for queued offline security events (single or batch <= 25).
 * POST /api/attempts/:attemptId/security-events
 */
export const ingestSecurityEventsHttp = async (req: Request, res: Response) => {
    try {
        const attemptId = String(req.params.attemptId || '').trim();
        if (!attemptId) return res.status(400).json({ error: 'Missing attemptId' });

        const rawEvents: IncomingSecurityEventPayload[] = Array.isArray(req.body?.events)
            ? req.body.events.slice(0, 25)
            : req.body?.eventType
                ? [req.body]
                : [];

        if (rawEvents.length === 0) {
            return res.status(400).json({ error: 'No security events provided' });
        }

        const processedIds: string[] = [];
        for (const ev of rawEvents) {
            const outcome = await recordSecurityEvent({ attemptId, payload: ev });
            if (outcome.ok && outcome.eventId) {
                processedIds.push(outcome.eventId);
            } else if (!outcome.ok && outcome.status === 404) {
                return res.status(404).json({ error: outcome.error });
            }
        }

        return res.status(200).json({ success: true, processedIds });
    } catch (err) {
        console.error('[SECURITY_EVENT_HTTP] Error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

/**
 * Admin: Fetch all persisted security alerts for an examination.
 * GET /api/exams/:id/security-alerts
 */
export const getExamSecurityAlerts = async (req: Request, res: Response) => {
    try {
        const examId = String(req.params.id || '').trim();
        if (!examId) return res.status(400).json({ error: 'Missing examId' });

        const { data: attempts, error: attErr } = await supabase
            .from('student_attempts')
            .select('id, student_name, roll_number')
            .eq('exam_id', examId);

        if (attErr) throw attErr;

        const attemptList = attempts || [];
        if (attemptList.length === 0) {
            return res.status(200).json({ alerts: [], unacknowledgedCount: 0 });
        }

        const attemptMap = new Map(attemptList.map(a => [a.id, a]));
        const attemptIds = attemptList.map(a => a.id);

        let { data: rows, error: vErr } = await supabase
            .from('violations')
            .select('*')
            .eq('exam_id', examId)
            .order('detected_at', { ascending: false })
            .limit(500);

        // Fallback if exam_id / detected_at columns are not yet present in DB
        if (vErr && vErr.code === '42703') {
            const retry = await supabase
                .from('violations')
                .select('*')
                .in('attempt_id', attemptIds)
                .order('timestamp', { ascending: false })
                .limit(500);
            rows = retry.data;
            vErr = retry.error;
        }

        if (vErr) throw vErr;

        const alerts = (rows || []).map(row => mapViolationRowToDTO(row, attemptMap.get(row.attempt_id)));
        const unacknowledgedCount = alerts.filter(a => !a.acknowledgedAt).length;

        return res.status(200).json({ alerts, unacknowledgedCount });
    } catch (err) {
        console.error('[GET_SECURITY_ALERTS] Error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

/**
 * Admin: Acknowledge a security alert while preserving full activity history.
 * POST /api/exams/:id/security-alerts/:alertId/acknowledge
 */
export const acknowledgeSecurityAlert = async (req: Request, res: Response) => {
    try {
        const examId = String(req.params.id || '').trim();
        const alertId = String(req.params.alertId || '').trim();
        const adminId = (req as any).user?.id || null;

        if (!examId || !alertId) {
            return res.status(400).json({ error: 'Missing examId or alertId' });
        }

        const nowISO = new Date().toISOString();

        const { data: updated, error: updErr } = await supabase
            .from('violations')
            .update({
                acknowledged_at: nowISO,
                acknowledged_by: adminId,
            })
            .eq('id', alertId)
            .eq('exam_id', examId)
            .is('acknowledged_at', null)
            .select('*')
            .maybeSingle();

        if (updErr) {
            return res.status(400).json({ error: updErr.message });
        }

        let finalRow = updated;
        if (!finalRow) {
            const { data: existing } = await supabase
                .from('violations')
                .select('*')
                .eq('id', alertId)
                .eq('exam_id', examId)
                .maybeSingle();
            if (!existing) {
                return res.status(404).json({ error: 'Security alert not found for this examination.' });
            }
            finalRow = existing;
        }

        const { data: attempt } = await supabase
            .from('student_attempts')
            .select('student_name, roll_number')
            .eq('id', finalRow.attempt_id)
            .maybeSingle();

        const alert = mapViolationRowToDTO(finalRow, attempt || undefined);
        emitSecurityAlertAckToMonitor(examId, {
            alertId: alert.id,
            acknowledgedAt: alert.acknowledgedAt!,
            acknowledgedBy: alert.acknowledgedBy,
        });

        return res.status(200).json({ success: true, alert });
    } catch (err) {
        console.error('[ACK_SECURITY_ALERT] Error:', err);
        return res.status(500).json({ error: 'Internal server error' });
    }
};

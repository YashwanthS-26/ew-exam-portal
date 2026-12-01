import * as crypto from 'crypto';

export interface CanonicalOption {
    id: string;
    text: string;
}

export interface FormattedStudentQuestion {
    id: string;
    text: string;
    options: CanonicalOption[];
    marks: number;
    negativeMarks: number;
}

/**
 * Unbiased Fisher-Yates shuffle backed by Node's cryptographically secure CSPRNG.
 */
export function cryptoFisherYates<T>(items: readonly T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
    return arr;
}

/**
 * Unbiased deterministic Fisher-Yates shuffle seeded via SHA-256 rejection sampling.
 * Used exclusively as a resilient fallback if an attempt has no persisted option order.
 */
export function deterministicShuffle<T>(items: readonly T[], seed: string): T[] {
    const arr = [...items];
    let counter = 0;

    const nextUniformInt = (maxExclusive: number): number => {
        if (maxExclusive <= 1) return 0;
        const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
        while (true) {
            const digest = crypto.createHash('sha256').update(`${seed}:${counter++}`).digest();
            const val = digest.readUInt32BE(0);
            if (val < limit) {
                return val % maxExclusive;
            }
        }
    };

    for (let i = arr.length - 1; i > 0; i--) {
        const j = nextUniformInt(i + 1);
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
    }
    return arr;
}

/**
 * Sorts raw database questions deterministically by order_index, created_at, and id.
 */
export function sortQuestionsDeterministically<T extends { id: string; order_index?: number | null; created_at?: string | null }>(
    questions: readonly T[]
): T[] {
    return [...questions].sort((a, b) => {
        const orderDiff = (Number(a.order_index) || 0) - (Number(b.order_index) || 0);
        if (orderDiff !== 0) return orderDiff;
        const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
        const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
        if (timeA !== timeB) return timeA - timeB;
        return String(a.id).localeCompare(String(b.id));
    });
}

/**
 * Extracts valid non-empty canonical options from a question record while preserving exact option text.
 * Supports 2, 3, 4, or arbitrary additional options cleanly without ever leaking correct_option.
 */
export function extractBaseOptions(q: Record<string, any>): CanonicalOption[] {
    const candidatePairs: CanonicalOption[] = [];

    if (Array.isArray(q.options) && q.options.length > 0) {
        q.options.forEach((opt: any, idx: number) => {
            const id = String(opt?.id || String.fromCharCode(65 + idx));
            const rawText = opt?.text;
            if (rawText !== null && rawText !== undefined && String(rawText).trim() !== '') {
                candidatePairs.push({ id, text: String(rawText) });
            }
        });
        return candidatePairs;
    }

    const columns: Array<[string, string]> = [
        ['A', 'option_a'],
        ['B', 'option_b'],
        ['C', 'option_c'],
        ['D', 'option_d'],
        ['E', 'option_e'],
        ['F', 'option_f'],
    ];

    for (const [id, col] of columns) {
        const rawText = q[col];
        if (rawText !== null && rawText !== undefined && String(rawText).trim() !== '') {
            candidatePairs.push({ id, text: String(rawText) });
        }
    }

    return candidatePairs;
}

/**
 * Generates an independent option permutation (canonical option IDs) for a single question.
 */
export function generateOptionOrderForQuestion(
    q: Record<string, any>,
    randomizeOptions: boolean
): string[] {
    const baseIds = extractBaseOptions(q).map(o => o.id);
    if (!randomizeOptions || baseIds.length <= 1) {
        return baseIds;
    }
    return cryptoFisherYates(baseIds);
}

/**
 * Generates an independent question sequence and per-question option orders for a new attempt.
 * Avoids identical complete question sequences across students in the same exam where permutations allow.
 */
export function assignQuestionsForAttempt(params: {
    allQuestions: readonly Record<string, any>[];
    questionsToDisplay?: number | null;
    randomizeQuestions: boolean;
    randomizeOptions: boolean;
    existingQuestionOrders?: readonly string[][];
    maxCollisionRetries?: number;
}): {
    assignedQuestionIds: string[];
    assignedOptionOrders: Record<string, string[]>;
} {
    const orderedPool = sortQuestionsDeterministically(params.allQuestions as any[]);
    const poolSize = orderedPool.length;
    if (poolSize === 0) {
        return { assignedQuestionIds: [], assignedOptionOrders: {} };
    }

    const requestedDisplay = Number(params.questionsToDisplay);
    const limit = requestedDisplay > 0 ? Math.min(requestedDisplay, poolSize) : poolSize;

    let selectedQuestions: Record<string, any>[];

    if (!params.randomizeQuestions) {
        selectedQuestions = orderedPool.slice(0, limit);
    } else {
        const existingSignatures = new Set<string>(
            (params.existingQuestionOrders || [])
                .filter(seq => Array.isArray(seq) && seq.length > 0)
                .map(seq => seq.join(','))
        );

        const maxRetries = params.maxCollisionRetries ?? 30;
        let candidate = cryptoFisherYates(orderedPool).slice(0, limit);

        for (let attempt = 0; attempt < maxRetries; attempt++) {
            const sig = candidate.map(q => q.id).join(',');
            if (!existingSignatures.has(sig)) {
                break;
            }
            candidate = cryptoFisherYates(orderedPool).slice(0, limit);
        }

        selectedQuestions = candidate;
    }

    const assignedQuestionIds = selectedQuestions.map(q => q.id);
    const assignedOptionOrders: Record<string, string[]> = {};

    for (const q of selectedQuestions) {
        assignedOptionOrders[q.id] = generateOptionOrderForQuestion(q, params.randomizeOptions);
    }

    return { assignedQuestionIds, assignedOptionOrders };
}

/**
 * Resolves the exact option orders for an existing attempt, filling in any missing entries without
 * altering already persisted option orders.
 */
export function reconcileAttemptOptionOrders(params: {
    questionsById: Map<string, Record<string, any>>;
    assignedQuestionIds: readonly string[];
    persistedOptionOrders: Record<string, string[]> | null | undefined;
    randomizeOptions: boolean;
}): {
    optionOrders: Record<string, string[]>;
    changed: boolean;
} {
    const existing = params.persistedOptionOrders && typeof params.persistedOptionOrders === 'object'
        ? params.persistedOptionOrders
        : {};
    const result: Record<string, string[]> = { ...existing };
    let changed = false;

    for (const qId of params.assignedQuestionIds) {
        const q = params.questionsById.get(qId);
        if (!q) continue;

        const baseIds = extractBaseOptions(q).map(o => o.id);
        const savedOrder = result[qId];

        if (!Array.isArray(savedOrder) || savedOrder.length === 0) {
            result[qId] = generateOptionOrderForQuestion(q, params.randomizeOptions);
            changed = true;
            continue;
        }

        // Preserve exact persisted order, deduplicated, and append any newly added option IDs safely
        const validSet = new Set(baseIds);
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const id of savedOrder) {
            if (validSet.has(id) && !seen.has(id)) {
                deduped.push(id);
                seen.add(id);
            }
        }
        for (const id of baseIds) {
            if (!seen.has(id)) {
                deduped.push(id);
                seen.add(id);
                changed = true;
            }
        }
        if (deduped.length !== savedOrder.length) {
            result[qId] = deduped;
            changed = true;
        }
    }

    return { optionOrders: result, changed };
}

/**
 * Formats assigned questions for the Student Client in the persisted question & option sequence.
 * Never includes answer keys (correct_option).
 */
export function formatQuestionsForClient(params: {
    questionsById: Map<string, Record<string, any>>;
    assignedQuestionIds: readonly string[];
    assignedOptionOrders: Record<string, string[]> | null | undefined;
    attemptId: string;
    randomizeOptions: boolean;
}): FormattedStudentQuestion[] {
    const formatted: FormattedStudentQuestion[] = [];

    for (const qId of params.assignedQuestionIds) {
        const q = params.questionsById.get(qId);
        if (!q) continue;

        const baseOptions = extractBaseOptions(q);
        const baseMap = new Map(baseOptions.map(o => [o.id, o]));
        const validIds = baseOptions.map(o => o.id);

        let orderedIds: string[] = [];
        const persisted = params.assignedOptionOrders?.[qId];

        if (Array.isArray(persisted) && persisted.length > 0) {
            const seen = new Set<string>();
            for (const id of persisted) {
                if (baseMap.has(id) && !seen.has(id)) {
                    orderedIds.push(id);
                    seen.add(id);
                }
            }
            for (const id of validIds) {
                if (!seen.has(id)) {
                    orderedIds.push(id);
                    seen.add(id);
                }
            }
        } else if (params.randomizeOptions && validIds.length > 1) {
            orderedIds = deterministicShuffle(validIds, `${params.attemptId}:${qId}`);
        } else {
            orderedIds = validIds;
        }

        const options: CanonicalOption[] = orderedIds
            .map(id => baseMap.get(id))
            .filter((o): o is CanonicalOption => Boolean(o));

        formatted.push({
            id: q.id,
            text: q.question_text,
            options,
            marks: Number(q.marks) || 1,
            negativeMarks: Number(q.negative_marks) || 0,
        });
    }

    return formatted;
}

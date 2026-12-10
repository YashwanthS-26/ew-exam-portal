export type AngleMode = 'DEG' | 'RAD';

export interface CalcResult {
    ok: true;
    value: number;
    formatted: string;
}

export interface CalcError {
    ok: false;
    error: string;
}

type Token =
    | { type: 'num'; value: number }
    | { type: 'op'; value: '+' | '-' | '*' | '/' | '^' | 'mod' | 'u-' | 'u+' | '%' | '!' }
    | { type: 'fn'; value: string }
    | { type: 'lparen' }
    | { type: 'rparen' };

const FUNCTIONS = new Set([
    'sin', 'cos', 'tan',
    'asin', 'acos', 'atan',
    'sqrt', 'sqr', 'abs',
    'log', 'ln', 'inv', 'fact',
]);

const CONSTANTS: Record<string, number> = {
    pi: Math.PI,
    'π': Math.PI,
    e: Math.E,
};

const MAX_EXPRESSION_LENGTH = 500;
const EPS = 1e-12;

function normalizeZero(n: number): number {
    return Object.is(n, -0) || Math.abs(n) < EPS ? 0 : n;
}

export function formatCalcNumber(n: number): string {
    if (!Number.isFinite(n)) return 'Error';
    const cleaned = normalizeZero(n);
    // Snap near-integers (e.g., sin(30 deg) = 0.49999999999999994 -> 0.5, tan(45 deg) -> 1)
    const rounded12 = Number(cleaned.toPrecision(12));
    if (Math.abs(rounded12) >= 1e14 || (rounded12 !== 0 && Math.abs(rounded12) < 1e-9)) {
        return rounded12.toExponential(8).replace(/\.?0+e/, 'e');
    }
    return String(rounded12);
}

function factorial(n: number): number {
    if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
        throw new Error('Factorial requires non-negative integer');
    }
    if (n > 170) {
        throw new Error('Math overflow');
    }
    let acc = 1;
    for (let i = 2; i <= n; i++) {
        acc *= i;
    }
    return acc;
}

function tokenize(rawInput: string): Token[] {
    const input = rawInput.trim();
    if (!input) throw new Error('Empty expression');
    if (input.length > MAX_EXPRESSION_LENGTH) {
        throw new Error('Expression too long');
    }

    const tokens: Token[] = [];
    let i = 0;

    const needsImplicitMult = (): boolean => {
        if (tokens.length === 0) return false;
        const prev = tokens[tokens.length - 1];
        return (
            prev.type === 'num' ||
            prev.type === 'rparen' ||
            (prev.type === 'op' && (prev.value === '%' || prev.value === '!'))
        );
    };

    const isUnaryContext = (): boolean => {
        if (tokens.length === 0) return true;
        const prev = tokens[tokens.length - 1];
        return (
            prev.type === 'lparen' ||
            prev.type === 'fn' ||
            (prev.type === 'op' && prev.value !== '%' && prev.value !== '!')
        );
    };

    while (i < input.length) {
        const ch = input[i];

        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        // Normalize visual unicode operators
        const normCh = ch === '×' ? '*' : ch === '÷' ? '/' : ch === '−' ? '-' : ch;

        // Number literal (including decimal & scientific notation like 1.5e-3)
        if ((normCh >= '0' && normCh <= '9') || normCh === '.') {
            if (needsImplicitMult()) {
                tokens.push({ type: 'op', value: '*' });
            }
            const start = i;
            let hasDot = false;
            while (i < input.length && ((input[i] >= '0' && input[i] <= '9') || input[i] === '.')) {
                if (input[i] === '.') {
                    if (hasDot) throw new Error('Invalid decimal number');
                    hasDot = true;
                }
                i++;
            }
            // Optional scientific exponent
            if (i < input.length && (input[i] === 'e' || input[i] === 'E')) {
                const next = input[i + 1];
                const next2 = input[i + 2];
                const isExpSign = (next === '+' || next === '-') && next2 !== undefined && next2 >= '0' && next2 <= '9';
                const isExpDigit = next !== undefined && next >= '0' && next <= '9';
                if (isExpSign || isExpDigit) {
                    i++;
                    if (input[i] === '+' || input[i] === '-') i++;
                    while (i < input.length && input[i] >= '0' && input[i] <= '9') i++;
                }
            }
            const numStr = input.slice(start, i);
            const num = Number(numStr);
            if (!Number.isFinite(num)) throw new Error('Invalid number');
            tokens.push({ type: 'num', value: num });
            continue;
        }

        if (normCh === 'π') {
            if (needsImplicitMult()) tokens.push({ type: 'op', value: '*' });
            tokens.push({ type: 'num', value: Math.PI });
            i++;
            continue;
        }

        // Identifier: function, constant, or 'mod'
        if (/[a-zA-Z]/.test(normCh)) {
            const start = i;
            while (i < input.length && /[a-zA-Z]/.test(input[i])) i++;
            const ident = input.slice(start, i).toLowerCase();

            if (ident === 'mod') {
                if (isUnaryContext()) throw new Error('Invalid mod placement');
                tokens.push({ type: 'op', value: 'mod' });
                continue;
            }
            if (ident in CONSTANTS) {
                if (needsImplicitMult()) tokens.push({ type: 'op', value: '*' });
                tokens.push({ type: 'num', value: CONSTANTS[ident] });
                continue;
            }
            if (FUNCTIONS.has(ident)) {
                if (needsImplicitMult()) tokens.push({ type: 'op', value: '*' });
                tokens.push({ type: 'fn', value: ident });
                continue;
            }
            throw new Error(`Unknown symbol: ${ident}`);
        }

        if (normCh === '(') {
            if (needsImplicitMult()) tokens.push({ type: 'op', value: '*' });
            tokens.push({ type: 'lparen' });
            i++;
            continue;
        }

        if (normCh === ')') {
            tokens.push({ type: 'rparen' });
            i++;
            continue;
        }

        if (normCh === '+' || normCh === '-') {
            if (isUnaryContext()) {
                tokens.push({ type: 'op', value: normCh === '-' ? 'u-' : 'u+' });
            } else {
                tokens.push({ type: 'op', value: normCh });
            }
            i++;
            continue;
        }

        if (normCh === '*' || normCh === '/' || normCh === '^') {
            if (isUnaryContext()) throw new Error('Invalid operator syntax');
            tokens.push({ type: 'op', value: normCh });
            i++;
            continue;
        }

        if (normCh === '%' || normCh === '!') {
            if (isUnaryContext()) throw new Error(`Invalid ${normCh} placement`);
            tokens.push({ type: 'op', value: normCh });
            i++;
            continue;
        }

        throw new Error(`Unsupported character: ${ch}`);
    }

    return tokens;
}

const PRECEDENCE: Record<string, number> = {
    '+': 1,
    '-': 1,
    '*': 2,
    '/': 2,
    'mod': 2,
    'u+': 3,
    'u-': 3,
    '^': 4,
    '%': 5,
    '!': 5,
};

const RIGHT_ASSOC = new Set(['^', 'u-', 'u+']);

export function evaluateExpression(rawInput: string, angleMode: AngleMode = 'DEG'): CalcResult | CalcError {
    try {
        const tokens = tokenize(rawInput);
        const output: Token[] = [];
        const opStack: Token[] = [];

        for (const tok of tokens) {
            if (tok.type === 'num') {
                output.push(tok);
            } else if (tok.type === 'fn') {
                opStack.push(tok);
            } else if (tok.type === 'op') {
                if (tok.value === '%' || tok.value === '!') {
                    // Postfix unary operators apply directly after reducing higher-precedence postfix ops
                    while (opStack.length > 0) {
                        const top = opStack[opStack.length - 1];
                        if (top.type === 'op' && PRECEDENCE[top.value] >= PRECEDENCE[tok.value]) {
                            output.push(opStack.pop()!);
                        } else {
                            break;
                        }
                    }
                    opStack.push(tok);
                } else {
                    const p1 = PRECEDENCE[tok.value];
                    while (opStack.length > 0) {
                        const top = opStack[opStack.length - 1];
                        if (top.type === 'fn') {
                            output.push(opStack.pop()!);
                            continue;
                        }
                        if (top.type === 'op') {
                            const p2 = PRECEDENCE[top.value];
                            if ((RIGHT_ASSOC.has(tok.value) && p1 < p2) || (!RIGHT_ASSOC.has(tok.value) && p1 <= p2)) {
                                output.push(opStack.pop()!);
                                continue;
                            }
                        }
                        break;
                    }
                    opStack.push(tok);
                }
            } else if (tok.type === 'lparen') {
                opStack.push(tok);
            } else if (tok.type === 'rparen') {
                let foundLeft = false;
                while (opStack.length > 0) {
                    const top = opStack.pop()!;
                    if (top.type === 'lparen') {
                        foundLeft = true;
                        break;
                    }
                    output.push(top);
                }
                if (!foundLeft) throw new Error('Mismatched parentheses');
                if (opStack.length > 0 && opStack[opStack.length - 1].type === 'fn') {
                    output.push(opStack.pop()!);
                }
            }
        }

        while (opStack.length > 0) {
            const top = opStack.pop()!;
            if (top.type === 'lparen' || top.type === 'rparen') {
                throw new Error('Mismatched parentheses');
            }
            output.push(top);
        }

        const stack: number[] = [];
        const toRad = (degOrRad: number) => (angleMode === 'DEG' ? (degOrRad * Math.PI) / 180 : degOrRad);
        const fromRad = (rad: number) => (angleMode === 'DEG' ? (rad * 180) / Math.PI : rad);

        for (const tok of output) {
            if (tok.type === 'num') {
                stack.push(tok.value);
                continue;
            }

            if (tok.type === 'op') {
                if (tok.value === 'u-') {
                    if (stack.length < 1) throw new Error('Invalid syntax');
                    stack.push(-stack.pop()!);
                } else if (tok.value === 'u+') {
                    if (stack.length < 1) throw new Error('Invalid syntax');
                    stack.push(+stack.pop()!);
                } else if (tok.value === '%') {
                    if (stack.length < 1) throw new Error('Invalid syntax');
                    stack.push(stack.pop()! / 100);
                } else if (tok.value === '!') {
                    if (stack.length < 1) throw new Error('Invalid syntax');
                    stack.push(factorial(stack.pop()!));
                } else {
                    if (stack.length < 2) throw new Error('Invalid syntax');
                    const b = stack.pop()!;
                    const a = stack.pop()!;
                    let res = 0;
                    if (tok.value === '+') res = a + b;
                    else if (tok.value === '-') res = a - b;
                    else if (tok.value === '*') res = a * b;
                    else if (tok.value === '/') {
                        if (b === 0) throw new Error('Division by zero');
                        res = a / b;
                    } else if (tok.value === 'mod') {
                        if (b === 0) throw new Error('Division by zero');
                        res = a % b;
                    } else if (tok.value === '^') {
                        res = Math.pow(a, b);
                        if (Number.isNaN(res)) throw new Error('Invalid power input');
                    }
                    if (!Number.isFinite(res)) throw new Error('Math overflow');
                    stack.push(res);
                }
                continue;
            }

            if (tok.type === 'fn') {
                if (stack.length < 1) throw new Error(`Missing argument for ${tok.value}`);
                const x = stack.pop()!;
                let res = 0;

                switch (tok.value) {
                    case 'sin':
                        res = Math.sin(toRad(x));
                        break;
                    case 'cos':
                        res = Math.cos(toRad(x));
                        break;
                    case 'tan': {
                        const rad = toRad(x);
                        if (Math.abs(Math.cos(rad)) < EPS) throw new Error('Undefined tan value');
                        res = Math.tan(rad);
                        break;
                    }
                    case 'asin':
                        if (x < -1 || x > 1) throw new Error('Domain error for asin');
                        res = fromRad(Math.asin(x));
                        break;
                    case 'acos':
                        if (x < -1 || x > 1) throw new Error('Domain error for acos');
                        res = fromRad(Math.acos(x));
                        break;
                    case 'atan':
                        res = fromRad(Math.atan(x));
                        break;
                    case 'sqrt':
                        if (x < 0) throw new Error('Invalid negative sqrt');
                        res = Math.sqrt(x);
                        break;
                    case 'sqr':
                        res = x * x;
                        break;
                    case 'abs':
                        res = Math.abs(x);
                        break;
                    case 'log':
                        if (x <= 0) throw new Error('Logarithm domain error');
                        res = Math.log10(x);
                        break;
                    case 'ln':
                        if (x <= 0) throw new Error('Logarithm domain error');
                        res = Math.log(x);
                        break;
                    case 'inv':
                        if (x === 0) throw new Error('Division by zero');
                        res = 1 / x;
                        break;
                    case 'fact':
                        res = factorial(x);
                        break;
                    default:
                        throw new Error(`Unsupported function ${tok.value}`);
                }

                if (!Number.isFinite(res)) throw new Error('Math overflow');
                stack.push(res);
            }
        }

        if (stack.length !== 1) {
            throw new Error('Invalid expression');
        }

        const finalVal = normalizeZero(stack[0]);
        if (!Number.isFinite(finalVal)) {
            throw new Error('Math overflow');
        }

        return {
            ok: true,
            value: finalVal,
            formatted: formatCalcNumber(finalVal),
        };
    } catch (err: any) {
        return {
            ok: false,
            error: err?.message || 'Error',
        };
    }
}

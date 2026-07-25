import * as t from '@babel/types';
import type { Scope } from '@babel/traverse';

/**
 * A deliberately bounded static string resolver.
 *
 * jswzl's optimization phase runs a full JavaScript interpreter over the AST to
 * resolve arbitrary references. That is deferred; this covers the slice that
 * actually decides whether analysis finds anything, because minifiers and
 * bundlers split every interesting string apart:
 *
 *     "/api/" + "v2/users"          →  /api/v2/users
 *     `${BASE}/login`               →  https://x.test/login
 *     ["a","b"].join("/")           →  a/b
 *     atob("aHR0cHM6Ly8...")        →  https://...
 *
 * Without this, an extractor sees fragments and reports nothing.
 */

/** Caps keep a pathological obfuscated bundle from turning into a hang. */
const MAX_NODES = 5_000;
const MAX_LENGTH = 100_000;
const MAX_DEPTH = 400;

interface Budget {
    nodes: number;
    /** Whether any string-ish literal contributed. Guards against reporting `1+2` as "3". */
    sawString: boolean;
    /** Identifier names currently being resolved, to break reference cycles. */
    resolving: Set<string>;
}

export interface Resolved {
    value: string;
    /** True when the value came from more than a single plain literal. */
    composed: boolean;
}

/**
 * Resolves a node to a static string, or null if it depends on anything dynamic.
 * `scope` enables single-hop constant folding through `const x = "…"` bindings.
 */
export function resolveString(node: t.Node, scope?: Scope): Resolved | null {
    const budget: Budget = { nodes: 0, sawString: false, resolving: new Set() };
    const value = walk(node, scope, budget, 0);
    if (value === null || !budget.sawString) return null;
    return { value, composed: !t.isStringLiteral(node) };
}

function walk(node: t.Node, scope: Scope | undefined, b: Budget, depth: number): string | null {
    if (++b.nodes > MAX_NODES || depth > MAX_DEPTH) return null;

    if (t.isStringLiteral(node)) {
        b.sawString = true;
        return node.value;
    }
    if (t.isNumericLiteral(node)) return String(node.value);
    if (t.isBooleanLiteral(node)) return String(node.value);
    if (t.isNullLiteral(node)) return 'null';

    if (t.isTemplateLiteral(node)) return walkTemplate(node, scope, b, depth);
    if (t.isBinaryExpression(node)) return walkBinary(node, scope, b, depth);
    if (t.isCallExpression(node)) return walkCall(node, scope, b, depth);
    if (t.isIdentifier(node)) return walkIdentifier(node, scope, b, depth);

    // Parenthesised / sequence expressions: the value is the final expression.
    if (t.isSequenceExpression(node)) {
        const last = node.expressions.at(-1);
        return last ? walk(last, scope, b, depth + 1) : null;
    }

    return null;
}

function walkTemplate(node: t.TemplateLiteral, scope: Scope | undefined, b: Budget, depth: number): string | null {
    b.sawString = true;
    let out = '';
    for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i]!.value.cooked ?? node.quasis[i]!.value.raw;
        const expr = node.expressions[i];
        if (expr) {
            const v = walk(expr, scope, b, depth + 1);
            if (v === null) return null;
            out += v;
        }
        if (out.length > MAX_LENGTH) return null;
    }
    return out;
}

function walkBinary(node: t.BinaryExpression, scope: Scope | undefined, b: Budget, depth: number): string | null {
    if (node.operator !== '+' || t.isPrivateName(node.left)) return null;

    // Minifiers produce deeply left-nested `+` chains. Unroll the left spine
    // iteratively so a 1000-term chain does not blow the call stack.
    const spine: t.Expression[] = [];
    let cur: t.Node = node;
    while (t.isBinaryExpression(cur) && cur.operator === '+' && !t.isPrivateName(cur.left)) {
        spine.push(cur.right as t.Expression);
        cur = cur.left;
        if (++b.nodes > MAX_NODES) return null;
    }
    spine.push(cur as t.Expression);
    spine.reverse();

    let out = '';
    for (const part of spine) {
        const v = walk(part, scope, b, depth + 1);
        if (v === null) return null;
        out += v;
        if (out.length > MAX_LENGTH) return null;
    }
    return out;
}

function walkCall(node: t.CallExpression, scope: Scope | undefined, b: Budget, depth: number): string | null {
    const callee = node.callee;

    // atob("…") — a staple of lightly obfuscated payloads and worth unwrapping.
    if (t.isIdentifier(callee, { name: 'atob' }) && node.arguments.length === 1) {
        const arg = walk(node.arguments[0] as t.Node, scope, b, depth + 1);
        if (arg === null) return null;
        return decodeBase64(arg);
    }

    // String.fromCharCode(72, 105)
    if (t.isMemberExpression(callee)
        && t.isIdentifier(callee.object, { name: 'String' })
        && t.isIdentifier(callee.property, { name: 'fromCharCode' })) {
        const codes: number[] = [];
        for (const arg of node.arguments) {
            if (!t.isNumericLiteral(arg)) return null;
            codes.push(arg.value);
        }
        if (codes.length === 0 || codes.length > 4096) return null;
        b.sawString = true;
        return String.fromCharCode(...codes);
    }

    if (!t.isMemberExpression(callee) || callee.computed || !t.isIdentifier(callee.property)) return null;
    const method = callee.property.name;

    // "a".concat("b", "c")
    if (method === 'concat') {
        const base = walk(callee.object, scope, b, depth + 1);
        if (base === null) return null;
        let out = base;
        for (const arg of node.arguments) {
            if (t.isSpreadElement(arg) || t.isArgumentPlaceholder(arg)) return null;
            const v = walk(arg, scope, b, depth + 1);
            if (v === null) return null;
            out += v;
            if (out.length > MAX_LENGTH) return null;
        }
        return out;
    }

    // ["a","b"].join("/")
    if (method === 'join' && t.isArrayExpression(callee.object)) {
        let sep = ',';
        if (node.arguments.length > 0) {
            const s = walk(node.arguments[0] as t.Node, scope, b, depth + 1);
            if (s === null) return null;
            sep = s;
        }
        const parts: string[] = [];
        for (const el of callee.object.elements) {
            if (el === null) { parts.push(''); continue; }
            if (t.isSpreadElement(el)) return null;
            const v = walk(el, scope, b, depth + 1);
            if (v === null) return null;
            parts.push(v);
        }
        const out = parts.join(sep);
        return out.length > MAX_LENGTH ? null : out;
    }

    return null;
}

function walkIdentifier(node: t.Identifier, scope: Scope | undefined, b: Budget, depth: number): string | null {
    if (!scope || b.resolving.has(node.name)) return null;

    const binding = scope.getBinding(node.name);
    // Only fold bindings that are never reassigned — anything else would be a guess.
    if (!binding || !binding.constant) return null;
    if (!binding.path.isVariableDeclarator()) return null;

    const init = binding.path.node.init;
    if (!init) return null;

    b.resolving.add(node.name);
    try {
        return walk(init, binding.scope, b, depth + 1);
    } finally {
        b.resolving.delete(node.name);
    }
}

/** Decodes base64, rejecting anything that does not come back as readable text. */
function decodeBase64(input: string): string | null {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(input) || input.length < 8 || input.length > 8192) return null;
    let decoded: string;
    try {
        decoded = Buffer.from(input, 'base64').toString('utf8');
    } catch {
        return null;
    }
    if (!decoded) return null;
    // Reject binary blobs: an image or a keystore decoded here is just noise.
    const printable = decoded.replace(/[^\x20-\x7e\t\n\r]/g, '').length;
    if (printable / decoded.length < 0.9) return null;
    return decoded;
}

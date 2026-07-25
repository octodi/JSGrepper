import type { Finding } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';

/**
 * DOM execution sinks. jswzl groups these under "call patterns … and other
 * relevant sinks"; for a tester they are the fastest route from "this bundle
 * handles attacker-influenced input" to "and here is where it lands".
 *
 * Presence is reported, not exploitability — proving the source reaches the sink
 * needs taint tracking, which the reference resolver in v2 is a prerequisite for.
 */

/**
 * Lookup tables are Maps, never object literals. These are keyed by identifiers
 * lifted straight out of the analysed source, and `({})["hasOwnProperty"]`
 * returns a truthy inherited function — a plain object would manufacture
 * findings from any bundle that calls a method named after one on
 * Object.prototype.
 */
const CALL_SINKS = new Map<string, { type: string; label: string }>([
    ['eval',               { type: 'sink.eval',           label: 'eval(…)' }],
    ['Function',           { type: 'sink.function-ctor',  label: 'Function(…)' }],
    ['new Function',       { type: 'sink.function-ctor',  label: 'new Function(…)' }],
    ['document.write',     { type: 'sink.document-write', label: 'document.write(…)' }],
    ['document.writeln',   { type: 'sink.document-write', label: 'document.writeln(…)' }],
    ['insertAdjacentHTML', { type: 'sink.insert-html',    label: 'insertAdjacentHTML(…)' }],
    ['execCommand',        { type: 'sink.exec-command',   label: 'execCommand(…)' }]
]);

/** Assigning to these properties parses the value as markup. */
const MARKUP_SINKS = new Map<string, string>([
    ['innerHTML', 'sink.inner-html'],
    ['outerHTML', 'sink.outer-html'],
    ['srcdoc',    'sink.srcdoc']
]);

/** Calls that navigate the browser somewhere. */
const NAVIGATION_CALLS = new Set(['open', 'assign', 'replace', 'navigate']);

const DANGEROUS_SCHEME = /^\s*(?:javascript|data|vbscript):/i;

export const sinks: Extractor = {
    name: 'sinks',
    category: 'call',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const call of ctx.c.calls) {
            const last = call.callee.split('.').at(-1) ?? '';
            const sink = CALL_SINKS.get(call.callee) ?? CALL_SINKS.get(last);
            if (sink) {
                out.push(finding(sink.type, 'call', 'medium', sink.label, call, ctx));
                continue;
            }

            // setTimeout/setInterval called with a *string* body is an eval in disguise.
            if ((last === 'setTimeout' || last === 'setInterval') && typeof call.args[0] === 'string') {
                out.push(finding('sink.timer-string', 'call', 'medium',
                    `${last}("${truncate(call.args[0]!)}", …)`, call, ctx));
            }

            // window.open(x), location.assign(x), location.replace(x)
            if (NAVIGATION_CALLS.has(last) && isNavigationReceiver(call.callee, last)) {
                const target = call.args[0];
                out.push(finding(
                    target && DANGEROUS_SCHEME.test(target) ? 'sink.dangerous-scheme' : 'sink.navigation',
                    'call',
                    target && DANGEROUS_SCHEME.test(target) ? 'high' : 'medium',
                    `${call.callee}(${target !== null && target !== undefined ? truncate(target) : '<dynamic>'})`,
                    call, ctx));
            }
        }

        for (const a of ctx.c.assignments) {
            const leaf = a.target.split('.').at(-1) ?? '';
            const shown = a.value !== null ? truncate(a.value) : (a.valueText ?? '<dynamic>');

            // A dangerous scheme is worth reporting wherever it is assigned.
            if (a.value !== null && DANGEROUS_SCHEME.test(a.value)) {
                out.push(finding('sink.dangerous-scheme', 'call', 'high',
                    `${a.target} = ${shown}`, a, ctx));
                continue;
            }

            const markup = MARKUP_SINKS.get(leaf);
            if (markup) {
                out.push(finding(markup, 'call', 'medium', `${a.target} = ${shown}`, a, ctx));
                continue;
            }

            // Navigation assignments: `location = x`, `location.href = x`. Unlike
            // markup sinks these matter most when the value is *dynamic*, which is
            // exactly the case a static-value-only check used to discard.
            if (isNavigationTarget(a.target, leaf)) {
                out.push(finding('sink.navigation', 'call',
                    a.value === null ? 'medium' : 'info',
                    `${a.target} = ${shown}`, a, ctx));
            }
        }

        return out;
    }
};

/**
 * Objects that make a `location` reference the browser's, rather than a local
 * variable or a response header. `location` is a common identifier in ordinary
 * code — the TypeScript compiler alone assigns to one hundreds of times — so an
 * explicit window-ish receiver is required.
 */
const WINDOW_ROOTS = new Set([
    'window', 'top', 'parent', 'self', 'globalThis',
    'document', 'contentWindow', 'frames'
]);

/** True for `window.location`, `parent.location.href`, `location.href` — not `headers.location`. */
function isNavigationTarget(target: string, leaf: string): boolean {
    const parts = target.split('.');

    if (leaf === 'location') {
        // A bare `location = x` is far more often a local variable than navigation.
        if (parts.length < 2) return false;
        return WINDOW_ROOTS.has(parts[parts.length - 2]!);
    }

    if (leaf !== 'href') return false;
    // `location.href`, and anything rooted at a window object leading to it.
    return parts.length >= 2 && parts[parts.length - 2] === 'location';
}

/** Distinguishes `location.replace(x)` from `String#replace`, and `window.open` from `db.open`. */
function isNavigationReceiver(callee: string, method: string): boolean {
    const parts = callee.split('.');
    if (parts.length < 2) return false;   // bare open()/replace() is somebody else's API
    const receiver = parts[parts.length - 2]!;
    return method === 'open' ? WINDOW_ROOTS.has(receiver) : receiver === 'location';
}

function truncate(v: string): string {
    return v.length > 80 ? v.slice(0, 80) + '…' : v;
}

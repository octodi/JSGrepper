import type { Finding, Severity } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';

/**
 * GraphQL documents embedded in client code. These are gold for testing: they
 * enumerate the exact fields and arguments the server exposes to this client.
 *
 * Detection is shape-based rather than a full parse — a named operation or
 * fragment header followed by a balanced selection set.
 */
const OPERATION = /\b(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]{0,2000}\))?\s*\{/g;
const ANONYMOUS = /(?:^|[\s(`])(query|mutation|subscription)\s*\{/g;
const FRAGMENT = /\bfragment\s+([A-Za-z_][A-Za-z0-9_]*)\s+on\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;

const SEVERITY = new Map<string, Severity>([
    ['query', 'medium'],
    ['mutation', 'medium'],
    ['subscription', 'medium']
]);

export const graphql: Extractor = {
    name: 'graphql',
    category: 'graphql',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const s of ctx.c.strings) {
            const v = s.value;
            // A document needs a selection set; this cheap gate skips the bulk.
            if (v.length < 12 || !v.includes('{') || !v.includes('}')) continue;
            if (!/\b(?:query|mutation|subscription|fragment)\b/.test(v)) continue;
            if (looksLikeCode(v)) continue;

            OPERATION.lastIndex = 0;
            for (const m of v.matchAll(OPERATION)) {
                const kind = m[1]!.toLowerCase();
                out.push(finding(
                    `graphql.${kind}`, 'graphql', SEVERITY.get(kind) ?? 'medium',
                    `${kind} ${m[2]}`, s, ctx));
            }

            FRAGMENT.lastIndex = 0;
            for (const m of v.matchAll(FRAGMENT)) {
                out.push(finding(
                    'graphql.fragment', 'graphql', 'info',
                    `fragment ${m[1]} on ${m[2]}`, s, ctx));
            }

            // Only fall back to the anonymous form when nothing named matched,
            // so `query GetUser { … }` is not reported twice.
            if (out.length === 0 || !out.some(f => f.line === s.line)) {
                ANONYMOUS.lastIndex = 0;
                for (const m of v.matchAll(ANONYMOUS)) {
                    const kind = m[1]!.toLowerCase();
                    out.push(finding(
                        `graphql.${kind}`, 'graphql', SEVERITY.get(kind) ?? 'medium',
                        `anonymous ${kind}`, s, ctx));
                }
            }
        }

        return out;
    }
};

/**
 * `query` and `mutation` are ordinary identifiers in JavaScript. Reject strings
 * that read as code or markup rather than a GraphQL document.
 */
function looksLikeCode(v: string): boolean {
    return /[;=]\s*(?:function|=>|\{)|<\/?[a-z]|\bvar\b|\bconst\b|\breturn\b/i.test(v);
}

import type { Collected } from '../collect.js';
import type { Category, Finding, Loc, Severity } from '../types.js';

export interface ExtractorContext {
    readonly c: Collected;
    /** The source line at `line` (1-based), trimmed and length-capped for display. */
    snippet(line: number): string | undefined;
}

export interface Extractor {
    /** Module name, used in logs and to disable an extractor wholesale. */
    name: string;
    category: Category;
    run(ctx: ExtractorContext): Finding[];
}

/** Convenience builder so extractors stay declarative. */
export function finding(
    type: string,
    category: Category,
    severity: Severity,
    value: string,
    loc: Loc,
    ctx: ExtractorContext
): Finding {
    return {
        type, category, severity, value,
        line: loc.line, col: loc.col, endLine: loc.endLine, endCol: loc.endCol,
        snippet: ctx.snippet(loc.line)
    };
}

export function makeContext(c: Collected): ExtractorContext {
    return {
        c,
        snippet(line: number) {
            const raw = c.lines[line - 1];
            if (raw === undefined) return undefined;
            const trimmed = raw.trim();
            return trimmed.length > 200 ? trimmed.slice(0, 200) + '…' : trimmed;
        }
    };
}

/** Shannon entropy in bits per character — the standard screen for random-looking secrets. */
export function entropy(s: string): number {
    if (!s) return 0;
    const freq = new Map<string, number>();
    for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
    let h = 0;
    for (const n of freq.values()) {
        const p = n / s.length;
        h -= p * Math.log2(p);
    }
    return h;
}

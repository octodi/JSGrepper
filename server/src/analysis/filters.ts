import { MAX_FINDINGS_PER_SCRIPT } from '../config.js';
import type { Finding, Severity } from './types.js';

/**
 * The last line of defence for signal quality. Extractors are written to be
 * generous; this decides what is actually worth a tester's attention.
 */

/** The same value at more than this many sites is a library constant, not a lead. */
const MAX_OCCURRENCES_PER_VALUE = 10;

/** Values longer than this are truncated before storage — the UI cannot use them anyway. */
const MAX_VALUE_LENGTH = 2000;

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, info: 2 };

/** Build-system artefacts that are structurally path-shaped but never routes. */
const NOISE = [
    /^webpack:\/\//,
    /^\/__webpack/,
    /(?:^|\/)node_modules\//,
    /^\/@(?:vite|fs|id)\//,
    /^\/?sourceMappingURL/i,
    /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\/?$/i,
    // Licence and spec boilerplate that ships inside almost every bundle.
    /^https?:\/\/(?:www\.)?(?:w3\.org|opensource\.org\/licenses|unlicense\.org|apache\.org\/licenses|mozilla\.org\/MPL|gnu\.org\/licenses|creativecommons\.org)\//i,
    /^https?:\/\/(?:www\.)?(?:github\.com\/[\w.-]+\/[\w.-]+\/(?:blob|issues|raw)\/|npmjs\.com\/package\/)/i,
    /^http:\/\/www\.w3\.org\/\d{4}\//
];

export function filter(findings: Finding[]): Finding[] {
    const seen = new Set<string>();
    const occurrences = new Map<string, number>();
    const kept: Finding[] = [];

    for (const f of findings) {
        // Defence in depth: a malformed finding should cost one result, not the
        // whole file's analysis.
        if (typeof f.value !== 'string' || !f.value || typeof f.type !== 'string') continue;
        if (isNoise(f)) continue;

        const exact = `${f.type}\0${f.value}\0${f.line}\0${f.col}`;
        if (seen.has(exact)) continue;
        seen.add(exact);

        const valueKey = `${f.type}\0${f.value}`;
        const n = (occurrences.get(valueKey) ?? 0) + 1;
        occurrences.set(valueKey, n);
        if (n > MAX_OCCURRENCES_PER_VALUE) continue;

        kept.push(f.value.length > MAX_VALUE_LENGTH
            ? { ...f, value: f.value.slice(0, MAX_VALUE_LENGTH) + '…' }
            : f);
    }

    kept.sort((a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
        || a.line - b.line
        || a.col - b.col
        || a.type.localeCompare(b.type));

    // Truncating after the sort means a flooded bundle loses its `info` tail,
    // never its high-severity head.
    return kept.slice(0, MAX_FINDINGS_PER_SCRIPT);
}

function isNoise(f: Finding): boolean {
    // Only path-shaped categories are screened; a secret that happens to sit in
    // node_modules is still a secret.
    if (f.category !== 'path' && f.category !== 'api-route') return false;
    return NOISE.some(re => re.test(f.value));
}

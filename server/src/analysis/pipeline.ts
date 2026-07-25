import { parse } from './parse.js';
import { collect, type Collected } from './collect.js';
import { EXTRACTORS, TEXT_ONLY_EXTRACTORS, makeContext } from './extractors/index.js';
import { filter } from './filters.js';
import type { AnalysisResult, Finding } from './types.js';

/**
 * parse → collect → extract → filter.
 *
 * The reference-resolution and string-simplification work jswzl runs as a
 * separate optimization phase happens inline during `collect`, via the bounded
 * resolver in strings.ts. A full interpreter pass would slot in between parse
 * and collect without disturbing anything else here.
 */
export function analyze(source: string): AnalysisResult {
    const started = Date.now();

    const { ast, error } = parse(source);
    if (!ast) return degraded(source, started, error);

    try {
        const collected = collect(ast, source);
        return {
            findings: filter(runExtractors(EXTRACTORS, collected)),
            status: 'done',
            durationMs: Date.now() - started
        };
    } catch (err) {
        // Babel traverses recursively, so an AST thousands of levels deep — which
        // is exactly what a string-concatenation obfuscator produces — can exhaust
        // the stack. Falling back beats losing the file.
        return degraded(source, started, `traversal failed: ${(err as Error).message}`);
    }
}

/**
 * A file we cannot walk still gets scanned for credentials. Reporting nothing
 * because a bundle tripped the parser is the worse failure.
 */
function degraded(source: string, started: number, reason?: string): AnalysisResult {
    return {
        findings: filter(runExtractors(TEXT_ONLY_EXTRACTORS, degradedCollect(source))),
        status: 'degraded',
        parseError: reason,
        durationMs: Date.now() - started
    };
}

function runExtractors(extractors: typeof EXTRACTORS, collected: Collected): Finding[] {
    const ctx = makeContext(collected);
    const out: Finding[] = [];
    for (const extractor of extractors) {
        try {
            out.push(...extractor.run(ctx));
        } catch (err) {
            // One bad extractor must not cost the whole file its analysis.
            process.emitWarning(`extractor "${extractor.name}" failed: ${(err as Error).message}`);
        }
    }
    return out;
}

/**
 * Builds a Collected from raw text, treating each line as a string literal.
 * Only the pattern-matching extractors can use this — there is no AST.
 */
function degradedCollect(source: string): Collected {
    const lines = source.split('\n');
    return {
        source,
        lines,
        strings: lines.map((text, i) => ({
            value: text,
            composed: false,
            partial: false,
            line: i + 1,
            col: 0,
            endLine: i + 1,
            endCol: text.length
        })),
        calls: [],
        members: [],
        objects: [],
        named: [],
        assignments: [],
        messageHandlers: [],
        messageRoutes: []
    };
}

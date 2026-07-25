import { parse as babelParse, type ParserOptions } from '@babel/parser';
import type { File } from '@babel/types';

const BASE_OPTIONS: ParserOptions = {
    sourceType: 'unambiguous',
    errorRecovery: true,
    // Bundles routinely contain fragments that are illegal at the top level of a
    // module. Tolerating them is the difference between analysing a file and
    // dropping it.
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowSuperOutsideMethod: true,
    allowNewTargetOutsideFunction: true,
    allowUndeclaredExports: true,
    // We never re-print, and comment attachment is measurably expensive on
    // multi-megabyte sources.
    attachComment: false
};

export interface ParseOutcome {
    ast: File | null;
    error?: string;
}

/**
 * Parses captured JavaScript as tolerantly as possible.
 *
 * JSX is attempted only as a fallback: the plugin changes how `a < b > c` is
 * read, so enabling it up front would misparse ordinary comparison-heavy code.
 * Shipped bundles have usually had JSX compiled away already.
 */
export function parse(source: string): ParseOutcome {
    try {
        return { ast: babelParse(source, BASE_OPTIONS) };
    } catch (first) {
        try {
            return { ast: babelParse(source, { ...BASE_OPTIONS, plugins: ['jsx'] }) };
        } catch {
            return { ast: null, error: (first as Error).message };
        }
    }
}

/**
 * Descriptor families, mirroring the grouping jswzl presents in its results view.
 * These become the second level of the findings tree in VS Code.
 */
export type Category =
    | 'secret'           // credentials and key material
    | 'crypto'           // PEM / OpenSSH / PGP blocks
    | 'api-route'        // endpoints and versioned routes
    | 'graphql'          // GraphQL documents
    | 'call'             // HTTP / Ajax sinks
    | 'schema'           // request-options and route-definition objects
    | 'client-behavior'  // storage, cookies, cross-origin messaging
    | 'framework'        // Angular and friends
    | 'path';            // paths and interesting file extensions

export type Severity = 'high' | 'medium' | 'info';

/** A location in the *beautified* source the server wrote to disk. 1-based line, 0-based column. */
export interface Loc {
    line: number;
    col: number;
    endLine: number;
    endCol: number;
}

export interface Finding extends Loc {
    /** Extractor id, e.g. `secret.aws.access-key`. Stable — the VS Code tree groups on it. */
    type: string;
    category: Category;
    severity: Severity;
    /** The extracted text itself. */
    value: string;
    /** Surrounding source line, trimmed, for display without opening the file. */
    snippet?: string;
}

export interface AnalysisResult {
    findings: Finding[];
    /** `done` when the AST parsed, `degraded` when we fell back to raw-text scanning. */
    status: 'done' | 'degraded' | 'error';
    parseError?: string;
    durationMs: number;
}

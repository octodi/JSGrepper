import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import beautifyPkg from 'js-beautify';

const beautifyJs = beautifyPkg.js;

/**
 * The server is the single writer of the canonical source file. Findings carry
 * line/col coordinates, and those must address the exact bytes VS Code opens —
 * so beautification has to happen here, not upstream in the Burp extension.
 */
export interface StoredSource {
    diskPath: string;
    /** Beautified text — this, not the raw input, is what gets analysed. */
    text: string;
    sha256: string;
}

const BEAUTIFY_OPTS = {
    indent_size: 2,
    end_with_newline: true,
    preserve_newlines: false,
    max_preserve_newlines: 2,
    wrap_line_length: 0,
    break_chained_methods: false
} as const;

export function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function store(
    workspace: string,
    pageHost: string,
    urlPath: string,
    raw: string,
    sourceUrl: string
): StoredSource {
    const dir = path.join(workspace, sanitize(pageHost));
    fs.mkdirSync(dir, { recursive: true });

    const file = uniquePath(path.join(dir, toSafeFilename(urlPath)));

    // A minified bundle is one enormous line; without beautifying first, every
    // finding would report line 1 and be useless to jump to.
    let body: string;
    try {
        body = beautifyJs(raw, BEAUTIFY_OPTS);
    } catch {
        body = raw; // never lose the capture over a formatting failure
    }

    const header =
        `// ==================================================\n` +
        `// Source  : ${sourceUrl}\n` +
        `// Page    : ${pageHost}\n` +
        `// Captured: ${new Date().toISOString()}\n` +
        `// ==================================================\n\n`;

    const text = header + body;
    fs.writeFileSync(file, text, 'utf8');

    return { diskPath: file, text, sha256: sha256(raw) };
}

/** Mirrors JsProxyHandler.toSafeFilename on the Burp side. */
export function toSafeFilename(urlPath: string): string {
    const clean = urlPath.replace(/[?#].*$/, '');
    const slash = clean.lastIndexOf('/');
    let name = slash >= 0 && slash < clean.length - 1 ? clean.slice(slash + 1) : 'index';
    if (!name.trim()) name = 'index';
    name = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!name.toLowerCase().endsWith('.js')) name += '.js';
    // Guard against a path segment long enough to blow the filesystem's name limit.
    if (name.length > 120) name = name.slice(0, 100) + '_' + name.slice(-16);
    return name;
}

export function sanitize(name: string): string {
    const s = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    return s || 'unknown';
}

/** If the name is taken, append _1, _2, … — same behaviour as the Burp extension. */
export function uniquePath(p: string): string {
    if (!fs.existsSync(p)) return p;
    const dir = path.dirname(p);
    const name = path.basename(p);
    const base = name.toLowerCase().endsWith('.js') ? name.slice(0, -3) : name;
    for (let n = 1; ; n++) {
        const candidate = path.join(dir, `${base}_${n}.js`);
        if (!fs.existsSync(candidate)) return candidate;
    }
}

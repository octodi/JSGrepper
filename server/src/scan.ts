import fs from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { MAX_SOURCE_BYTES } from './config.js';
import type { Database } from './db/index.js';
import { AnalysisPool, type AnalyzedEvent } from './queue/pool.js';
import { sanitize, sha256, store } from './storage/files.js';

const EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

/** Directories that are never worth walking into. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'coverage']);

/**
 * Average bytes per line above which a file is treated as minified. Server-written
 * sources sit around 30–60; a minified bundle is in the thousands.
 */
const MINIFIED_AVG_LINE = 250;

export interface ScanSummary {
    found: number;
    queued: number;
    skippedDuplicate: number;
    skippedTooLarge: number;
    normalized: number;
    analyzed: number;
    errors: number;
}

/**
 * Analyses JavaScript already sitting on disk.
 *
 * Files the server itself wrote are already beautified, so they are analysed
 * **in place** — re-running them through the ingest path would reformat and
 * duplicate the entire corpus. Only files that are actually minified get a
 * normalised copy written, because line numbers are useless on a single-line
 * bundle and jump-to-location has to work.
 */
export async function scan(
    cfg: Config,
    db: Database,
    pool: AnalysisPool,
    log: (msg: string) => void
): Promise<ScanSummary> {
    const root = cfg.scanDir!;
    if (!fs.existsSync(root)) throw new Error(`no such directory: ${root}`);
    if (!fs.statSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);

    const summary: ScanSummary = {
        found: 0, queued: 0, skippedDuplicate: 0, skippedTooLarge: 0,
        normalized: 0, analyzed: 0, errors: 0
    };

    const files = [...walk(root)];
    summary.found = files.length;
    log(`found ${files.length} JavaScript file(s) under ${root}`);
    if (files.length === 0) return summary;

    const pending = new Set<number>();

    for (const file of files) {
        let raw: string;
        let size: number;
        try {
            size = fs.statSync(file).size;
            if (size > MAX_SOURCE_BYTES) { summary.skippedTooLarge++; continue; }
            raw = fs.readFileSync(file, 'utf8');
        } catch (err) {
            log(`  cannot read ${file}: ${(err as Error).message}`);
            summary.errors++;
            continue;
        }

        const hash = sha256(raw);
        const existing = db.findBySha(hash);

        if (existing && !cfg.force) {
            summary.skippedDuplicate++;
            continue;
        }

        // Group by the first path segment below the root. For a capture folder
        // that is the page host, which is exactly how the VS Code tree groups.
        const relative = path.relative(root, file);
        const segments = relative.split(path.sep);
        const host = segments.length > 1 ? segments[0]! : path.basename(root);
        const urlPath = '/' + segments.join('/');

        let diskPath = file;
        if (isMinified(raw)) {
            // Write a readable copy so reported locations mean something.
            try {
                diskPath = store(cfg.workspace, path.join('_normalized', sanitize(host)),
                    urlPath, raw, `file://${file}`).diskPath;
                summary.normalized++;
            } catch (err) {
                log(`  cannot normalise ${file}: ${(err as Error).message}`);
                summary.errors++;
                continue;
            }
        }

        let id: number;
        if (existing) {
            id = existing.id;                       // --force: re-analyse in place
        } else {
            id = db.insertScript({
                sha256: hash, host, pageHost: host,
                path: urlPath, url: `file://${file}`,
                size, diskPath
            });
        }

        pending.add(id);
        summary.queued++;
    }

    log(`queued ${summary.queued}, skipped ${summary.skippedDuplicate} already analysed`
        + (summary.normalized ? `, normalised ${summary.normalized} minified file(s)` : ''));
    if (summary.queued === 0) return summary;

    // Drive the pool to completion, reporting progress as results land.
    await new Promise<void>(resolve => {
        const tick = Math.max(1, Math.floor(pending.size / 10));

        pool.on('analyzed', (e: AnalyzedEvent) => {
            if (!pending.delete(e.scriptId)) return;
            summary.analyzed++;
            if (e.status === 'error') summary.errors++;
            if (summary.analyzed % tick === 0 || pending.size === 0) {
                log(`  analysed ${summary.analyzed}/${summary.queued}`);
            }
            if (pending.size === 0) resolve();
        });

        for (const id of [...pending]) pool.enqueue(id);
    });

    return summary;
}

/** Yields every JavaScript file under `dir`, skipping build output and dot-directories. */
function* walk(dir: string, depth = 0): Generator<string> {
    if (depth > 24) return;

    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        // Not following symlinks keeps a cyclic tree from hanging the scan.
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
            yield* walk(full, depth + 1);
        } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
            yield full;
        }
    }
}

function isMinified(source: string): boolean {
    const lines = source.split('\n').length;
    return source.length / lines > MINIFIED_AVG_LINE;
}

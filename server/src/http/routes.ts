import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { Config } from '../config.js';
import type { Database, FindingQuery } from '../db/index.js';
import type { AnalysisPool } from '../queue/pool.js';
import { sha256, store } from '../storage/files.js';
import type { EventStream } from './sse.js';

export interface Context {
    cfg: Config;
    db: Database;
    pool: AnalysisPool;
    events: EventStream;
}

/** What the Burp extension POSTs for every JavaScript response it sees. */
interface IngestBody {
    /** Host the script was served from. */
    host?: string;
    /** Host of the top-level page that caused the load. */
    pageHost?: string;
    path?: string;
    url?: string;
    /** Raw, un-beautified source. The server owns formatting. */
    content?: string;
    timestamp?: number;
}

export async function route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    ctx: Context
): Promise<void> {
    const { pathname } = url;
    const method = req.method ?? 'GET';

    if (method === 'GET' && pathname === '/api/v1/health') {
        return json(res, 200, { ok: true, version: 1, queue: ctx.pool.depth, clients: ctx.events.size });
    }

    if (method === 'POST' && pathname === '/api/v1/scripts') {
        return ingest(req, res, ctx);
    }

    if (method === 'GET' && pathname === '/api/v1/scripts') {
        const host = url.searchParams.get('host') ?? undefined;
        return json(res, 200, { scripts: ctx.db.listScripts(host) });
    }

    const content = /^\/api\/v1\/scripts\/(\d+)\/content$/.exec(pathname);
    if (method === 'GET' && content) {
        return sendContent(res, ctx, Number(content[1]));
    }

    const script = /^\/api\/v1\/scripts\/(\d+)$/.exec(pathname);
    if (method === 'GET' && script) {
        const row = ctx.db.getScript(Number(script[1]));
        return row ? json(res, 200, row) : json(res, 404, { error: 'no such script' });
    }

    if (method === 'GET' && pathname === '/api/v1/findings') {
        return json(res, 200, { findings: ctx.db.listFindings(findingQuery(url)) });
    }

    if (method === 'GET' && pathname === '/api/v1/hosts') {
        return json(res, 200, { hosts: ctx.db.listHosts() });
    }

    if (method === 'GET' && pathname === '/api/v1/stats') {
        return json(res, 200, {
            ...ctx.db.stats(),
            queue: ctx.pool.depth,
            severity: ctx.db.severityCounts(),
            workspace: ctx.cfg.workspace,
            db: ctx.cfg.db
        });
    }

    if (method === 'GET' && pathname === '/api/v1/events') {
        return ctx.events.subscribe(req, res);
    }

    json(res, 404, { error: 'not found' });
}

// ── ingest ────────────────────────────────────────────────────────────────────

async function ingest(req: IncomingMessage, res: ServerResponse, ctx: Context): Promise<void> {
    let body: IngestBody;
    try {
        body = JSON.parse(await readBody(req)) as IngestBody;
    } catch (err) {
        return json(res, 400, { error: (err as Error).message });
    }

    const content = body.content;
    if (typeof content !== 'string' || content.length === 0) {
        return json(res, 400, { error: 'content is required' });
    }

    const host = clean(body.host) || 'unknown';
    const pageHost = clean(body.pageHost) || host;
    const path = clean(body.path) || '/script.js';
    const url = clean(body.url) || `http://${host}${path}`;

    // Same body, different URL: cache busting, a CDN mirror, or a bundle shared
    // across hosts. Record the sighting and skip re-analysis.
    const hash = sha256(content);
    const existing = ctx.db.findBySha(hash);
    if (existing) {
        ctx.db.recordSighting(existing.id, url, host, pageHost);
        return json(res, 200, { id: existing.id, sha256: hash, duplicate: true, status: existing.status });
    }

    let stored;
    try {
        stored = store(ctx.cfg.workspace, pageHost, path, content, url);
    } catch (err) {
        return json(res, 500, { error: `cannot write source: ${(err as Error).message}` });
    }

    const id = ctx.db.insertScript({
        sha256: hash,
        host, pageHost, path, url,
        size: Buffer.byteLength(content),
        diskPath: stored.diskPath
    });

    ctx.pool.enqueue(id);
    ctx.events.broadcast('script', { id, host, pageHost, path, url, diskPath: stored.diskPath });

    json(res, 201, { id, sha256: hash, duplicate: false, diskPath: stored.diskPath });
}

async function sendContent(res: ServerResponse, ctx: Context, id: number): Promise<void> {
    const row = ctx.db.getScript(id);
    if (!row) return json(res, 404, { error: 'no such script' });
    try {
        const text = await readFile(row.disk_path, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(text);
    } catch (err) {
        json(res, 410, { error: `source no longer on disk: ${(err as Error).message}` });
    }
}

// ── helpers ───────────────────────────────────────────────────────────────────

function findingQuery(url: URL): FindingQuery {
    const p = url.searchParams;
    const num = (key: string) => {
        const raw = p.get(key);
        if (raw === null) return undefined;
        const n = Number(raw);
        return Number.isFinite(n) ? n : undefined;
    };
    return {
        host: p.get('host') ?? undefined,
        category: p.get('category') ?? undefined,
        type: p.get('type') ?? undefined,
        severity: p.get('severity') ?? undefined,
        q: p.get('q') ?? undefined,
        since: num('since'),
        limit: num('limit'),
        offset: num('offset')
    };
}

/** Strips control characters that would corrupt a path or a log line. */
function clean(value: unknown): string {
    if (typeof value !== 'string') return '';
    // eslint-disable-next-line no-control-regex
    return value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 2048);
}

export function json(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const limit = MAX_BODY_BYTES;

        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) {
                reject(new Error(`request body exceeds ${limit} bytes`));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

/** Ingest bodies are JSON-wrapped source, so allow headroom over the source cap. */
const MAX_BODY_BYTES = 48 * 1024 * 1024;

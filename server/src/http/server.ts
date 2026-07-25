import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { AnalysisPool } from '../queue/pool.js';
import { json, route, type Context } from './routes.js';
import { EventStream } from './sse.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export interface ServerHandle {
    events: EventStream;
    close(): Promise<void>;
}

export function createServer(cfg: Config, db: Database, pool: AnalysisPool): {
    server: http.Server;
    handle: ServerHandle;
} {
    const events = new EventStream();
    const ctx: Context = { cfg, db, pool, events };

    const server = http.createServer((req, res) => {
        void handle(req, res, ctx);
    });

    // The captured corpus is sensitive; refuse to serve a half-open connection.
    server.headersTimeout = 30_000;
    server.requestTimeout = 120_000;

    return {
        server,
        handle: {
            events,
            close: () => new Promise<void>(resolve => {
                events.close();
                server.close(() => resolve());
            })
        }
    };
}

async function handle(req: IncomingMessage, res: ServerResponse, ctx: Context): Promise<void> {
    const denial = guard(req, ctx.cfg);
    if (denial) return json(res, 403, { error: denial });

    let url: URL;
    try {
        url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
        return json(res, 400, { error: 'malformed request URL' });
    }

    try {
        await route(req, res, url, ctx);
    } catch (err) {
        if (!res.headersSent) json(res, 500, { error: (err as Error).message });
        else res.end();
    }
}

/**
 * This server holds every script a tester has browsed through, so a page in the
 * user's own browser must not be able to reach it.
 *
 * - A `Host` outside loopback means the request arrived via a rebound DNS name.
 * - An `Origin` header means a browser sent it; Burp and VS Code never do.
 *
 * No CORS headers are ever emitted, so even a request that slipped through
 * could not have its response read cross-origin.
 */
function guard(req: IncomingMessage, cfg: Config): string | null {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    if (host && !LOOPBACK_HOSTS.has(host) && host !== cfg.host.toLowerCase()) {
        return 'host not permitted';
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin && origin !== 'null') {
        try {
            if (!LOOPBACK_HOSTS.has(new URL(origin).hostname.toLowerCase())) {
                return 'cross-origin requests are not accepted';
            }
        } catch {
            return 'malformed Origin header';
        }
    }

    return null;
}

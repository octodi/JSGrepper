import type { IncomingMessage, ServerResponse } from 'node:http';

/** Nudges proxies and idle-timeout logic so the stream survives quiet periods. */
const KEEPALIVE_MS = 25_000;

export type EventName = 'script' | 'analyzed' | 'hello';

/**
 * Server-sent events for pushing ingest and analysis updates to VS Code.
 * The traffic is one-way, so this needs no dependency and no handshake — a
 * dropped connection just reconnects and re-reads.
 */
export class EventStream {
    private readonly clients = new Set<ServerResponse>();
    private readonly keepalive: NodeJS.Timeout;

    constructor() {
        this.keepalive = setInterval(() => {
            for (const res of this.clients) res.write(': keepalive\n\n');
        }, KEEPALIVE_MS);
        this.keepalive.unref();
    }

    get size(): number {
        return this.clients.size;
    }

    subscribe(req: IncomingMessage, res: ServerResponse): void {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });

        this.clients.add(res);
        this.send(res, 'hello', { ok: true });

        const drop = () => {
            this.clients.delete(res);
        };
        req.on('close', drop);
        req.on('error', drop);
        res.on('error', drop);
    }

    broadcast(event: EventName, data: unknown): void {
        for (const res of this.clients) this.send(res, event, data);
    }

    close(): void {
        clearInterval(this.keepalive);
        for (const res of this.clients) res.end();
        this.clients.clear();
    }

    private send(res: ServerResponse, event: EventName, data: unknown): void {
        try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
            this.clients.delete(res);
        }
    }
}

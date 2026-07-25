import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { ANALYSIS_TIMEOUT_MS, MAX_SOURCE_BYTES } from '../config.js';
import type { Database } from '../db/index.js';
import type { WorkerRequest, WorkerResponse } from './worker.js';

/**
 * How to start an analysis worker.
 *
 * From a normal `tsc` build the worker is a real file next to this one. A
 * single-file bundle has no such file, so the build inlines the worker's source
 * and we hand it to `new Worker(..., { eval: true })` instead. Keeping both
 * paths here is what lets the same code run from `dist/` and from a packaged
 * binary — every executable packager trips over a worker loaded by file path.
 */
function workerEntry(): { spec: string | URL; options: { eval?: true; execArgv: string[] } } {
    const inlined = (globalThis as { __JSG_WORKER_SOURCE__?: string }).__JSG_WORKER_SOURCE__;
    // Workers inherit the parent's execArgv by default, so any flag the user
    // happens to be running node with (--input-type, --experimental-*) can
    // make the worker refuse to start. The analysis worker needs none of them.
    return typeof inlined === 'string'
        ? { spec: inlined, options: { eval: true, execArgv: [] } }
        : { spec: new URL('./worker.js', import.meta.url), options: { execArgv: [] } };
}

interface Slot {
    worker: Worker;
    scriptId: number | null;
    timer: NodeJS.Timeout | null;
}

export interface AnalyzedEvent {
    scriptId: number;
    status: 'done' | 'degraded' | 'error';
    findings: number;
    durationMs: number;
}

/**
 * Fixed pool of analysis workers.
 *
 * Babel on a multi-megabyte bundle is both CPU- and memory-hungry, so the work
 * is kept off the HTTP thread entirely and each job is given a hard deadline —
 * a pathological file loses its own slot and nothing else.
 */
export class AnalysisPool extends EventEmitter {
    private readonly slots: Slot[] = [];
    private readonly queue: number[] = [];
    private readonly queued = new Set<number>();
    private stopped = false;

    constructor(private readonly db: Database, threads: number) {
        super();
        for (let i = 0; i < threads; i++) this.slots.push(this.spawn());
    }

    get depth(): number {
        return this.queue.length + this.slots.filter(s => s.scriptId !== null).length;
    }

    enqueue(scriptId: number): void {
        if (this.stopped || this.queued.has(scriptId)) return;
        this.queued.add(scriptId);
        this.queue.push(scriptId);
        this.pump();
    }

    /** Re-queues anything a previous run left unfinished. */
    resume(): number {
        this.db.resetStale();
        const pending = this.db.pendingScripts();
        for (const s of pending) this.enqueue(s.id);
        return pending.length;
    }

    async shutdown(): Promise<void> {
        this.stopped = true;
        this.queue.length = 0;
        await Promise.all(this.slots.map(async slot => {
            if (slot.timer) clearTimeout(slot.timer);
            await slot.worker.terminate();
        }));
    }

    // ── internals ─────────────────────────────────────────────────────────────

    private spawn(): Slot {
        const entry = workerEntry();
        const worker = new Worker(entry.spec as string, entry.options);
        const slot: Slot = { worker, scriptId: null, timer: null };

        worker.on('message', (res: WorkerResponse) => this.complete(slot, res));
        worker.on('error', err => {
            // An OOM or an internal crash lands here; the file is marked and the
            // slot replaced so the queue keeps moving.
            this.fail(slot, `worker crashed: ${err.message}`);
        });
        worker.unref();

        return slot;
    }

    private pump(): void {
        if (this.stopped) return;
        for (const slot of this.slots) {
            if (slot.scriptId !== null) continue;
            const next = this.queue.shift();
            if (next === undefined) return;
            // Claim the slot synchronously. `dispatch` awaits a file read, so
            // marking it busy in there would let every enqueue in this tick pick
            // the same slot and clobber one another's results.
            slot.scriptId = next;
            void this.dispatch(slot, next);
        }
    }

    private async dispatch(slot: Slot, scriptId: number): Promise<void> {
        const abandon = (reason?: string): void => {
            this.clearSlot(slot);
            if (reason) this.finish(scriptId, [], 'error', reason, 0);
            else this.queued.delete(scriptId);
            this.pump();
        };

        const row = this.db.getScript(scriptId);
        if (!row) return abandon();

        let source: string;
        try {
            source = await readFile(row.disk_path, 'utf8');
        } catch (err) {
            return abandon(`cannot read source: ${(err as Error).message}`);
        }

        if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) {
            return abandon(`source exceeds ${MAX_SOURCE_BYTES} byte limit`);
        }

        // The slot may have been reclaimed by a timeout while we were reading.
        if (slot.scriptId !== scriptId) return;

        this.db.setStatus(scriptId, 'analyzing');
        slot.timer = setTimeout(() => {
            this.fail(slot, `analysis exceeded ${ANALYSIS_TIMEOUT_MS}ms`);
        }, ANALYSIS_TIMEOUT_MS);

        slot.worker.postMessage({ scriptId, source } satisfies WorkerRequest);
    }

    private complete(slot: Slot, res: WorkerResponse): void {
        // Ignore a straggler from a worker that has since been replaced.
        if (slot.scriptId !== res.scriptId) return;
        this.clearSlot(slot);
        this.finish(res.scriptId, res.findings, res.status, res.parseError, res.durationMs);
        this.pump();
    }

    /** Kills the slot's worker and replaces it — used for timeouts and crashes. */
    private fail(slot: Slot, reason: string): void {
        const scriptId = slot.scriptId;
        this.clearSlot(slot);
        void slot.worker.terminate();

        const replacement = this.spawn();
        const index = this.slots.indexOf(slot);
        if (index >= 0) this.slots[index] = replacement;

        if (scriptId !== null) this.finish(scriptId, [], 'error', reason, 0);
        this.pump();
    }

    private clearSlot(slot: Slot): void {
        if (slot.timer) clearTimeout(slot.timer);
        slot.timer = null;
        slot.scriptId = null;
    }

    private finish(
        scriptId: number,
        findings: WorkerResponse['findings'],
        status: 'done' | 'degraded' | 'error',
        parseError: string | undefined,
        durationMs: number
    ): void {
        this.queued.delete(scriptId);
        try {
            this.db.saveFindings(scriptId, findings, status, parseError);
        } catch (err) {
            process.emitWarning(`failed to persist findings for script ${scriptId}: ${(err as Error).message}`);
            return;
        }
        this.emit('analyzed', {
            scriptId, status, findings: findings.length, durationMs
        } satisfies AnalyzedEvent);
    }
}

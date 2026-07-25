import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
// Deliberately the compiled output, not src/. The pool spawns a real worker
// thread, which needs real .js on disk — and testing the built artifact is
// where wiring bugs between the two halves actually show up.
import { Database } from '../dist/db/index.js';
import { AnalysisPool, type AnalyzedEvent } from '../dist/queue/pool.js';
import { store } from '../dist/storage/files.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'jsg-pool-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * These exercise the seam the unit tests miss: analysis runs in a worker thread
 * and the results are written by the main thread. Both halves can be perfectly
 * correct while the wiring between them silently drops every finding — which is
 * exactly what a stray inherited `execArgv` flag once caused here.
 */
function waitFor(pool: AnalysisPool, scriptId: number): Promise<AnalyzedEvent> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no analyzed event within 20s')), 20_000);
        pool.on('analyzed', (e: AnalyzedEvent) => {
            if (e.scriptId !== scriptId) return;
            clearTimeout(timer);
            resolve(e);
        });
    });
}

describe('analysis pool', () => {
    const db = new Database(path.join(tmp, 'pool.jsg'));
    const pool = new AnalysisPool(db, 2);
    afterAll(async () => { await pool.shutdown(); db.close(); });

    it('runs a script through a worker and persists the findings', async () => {
        const source = 'const k = "AKIAIOSFODNN7EXAMPLE";\n'
            + 'fetch("/api/v2/orders", { method: "POST" });\n'
            + 'localStorage.setItem("authToken", k);\n';
        const stored = store(tmp, 'pool.test', '/a.js', source, 'https://pool.test/a.js');

        const id = db.insertScript({
            sha256: 'b'.repeat(64), host: 'pool.test', pageHost: 'pool.test',
            path: '/a.js', url: 'https://pool.test/a.js',
            size: source.length, diskPath: stored.diskPath
        });

        pool.enqueue(id);
        const event = await waitFor(pool, id);

        expect(event.status).toBe('done');
        expect(event.findings).toBeGreaterThan(0);

        // The event reporting findings is not enough — they must be in the database,
        // which is the only thing VS Code ever reads.
        const persisted = db.listFindings({ host: 'pool.test' });
        expect(persisted.length).toBe(event.findings);
        expect(persisted.some(f => f.type === 'secret.aws.access-key')).toBe(true);
        expect(db.getScript(id)!.status).toBe('done');
    });

    it('completes every script when a burst is enqueued in one tick', async () => {
        // A single page load makes Burp stream many scripts at once. Claiming a
        // worker slot asynchronously used to let them all grab the same slot,
        // so every result but the first was dropped and those scripts stayed
        // 'analyzing' for ever.
        const count = 12;
        const ids: number[] = [];

        for (let i = 0; i < count; i++) {
            const source = `const k${i} = "AKIAIOSFODNN7EXAMPLE";\nfetch("/api/v2/item/${i}");\n`;
            const stored = store(tmp, 'burst.test', `/b${i}.js`, source, `https://burst.test/b${i}.js`);
            ids.push(db.insertScript({
                // Padded with a non-digit: "burst1"+zeros and "burst10"+zeros
                // would otherwise be the same 64-character string.
                sha256: `burst${i}`.padEnd(64, 'x'), host: 'burst.test', pageHost: 'burst.test',
                path: `/b${i}.js`, url: `https://burst.test/b${i}.js`,
                size: source.length, diskPath: stored.diskPath
            }));
        }

        const settled = new Promise<void>(resolve => {
            const outstanding = new Set(ids);
            pool.on('analyzed', (e: AnalyzedEvent) => {
                if (outstanding.delete(e.scriptId) && outstanding.size === 0) resolve();
            });
        });

        for (const id of ids) pool.enqueue(id);
        await settled;

        for (const id of ids) expect(db.getScript(id)!.status).toBe('done');
        expect(db.listFindings({ host: 'burst.test' }).length).toBeGreaterThanOrEqual(count);
        expect(pool.depth).toBe(0);
    });

    it('marks a script whose source vanished as errored rather than hanging', async () => {
        const id = db.insertScript({
            sha256: 'c'.repeat(64), host: 'gone.test', pageHost: 'gone.test',
            path: '/missing.js', url: 'https://gone.test/missing.js',
            size: 10, diskPath: path.join(tmp, 'does-not-exist.js')
        });

        pool.enqueue(id);
        const event = await waitFor(pool, id);

        expect(event.status).toBe('error');
        expect(db.getScript(id)!.parse_error).toMatch(/cannot read source/);
    });

    it('reports degraded status for a file that will not parse', async () => {
        const broken = 'function ( { ;;; \n const k = "AKIAIOSFODNN7EXAMPLE"; \n }}}(((';
        const file = path.join(tmp, 'broken.js');
        writeFileSync(file, broken, 'utf8');

        const id = db.insertScript({
            sha256: 'd'.repeat(64), host: 'broken.test', pageHost: 'broken.test',
            path: '/broken.js', url: 'https://broken.test/broken.js',
            size: broken.length, diskPath: file
        });

        pool.enqueue(id);
        const event = await waitFor(pool, id);

        expect(event.status).toBe('degraded');
        expect(db.listFindings({ host: 'broken.test' }).length).toBeGreaterThan(0);
    });
});

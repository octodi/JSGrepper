#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs, USAGE, UsageError, type Config } from './config.js';
import { Database } from './db/index.js';
import { AnalysisPool, type AnalyzedEvent } from './queue/pool.js';
import { createServer } from './http/server.js';
import { scan } from './scan.js';

/**
 * `node:sqlite` is stable from Node 24 but still emits an experimental warning
 * on 22.x. Nothing the user can act on, so drop that one line and let every
 * other warning through untouched.
 */
function quietenSqliteWarning(): void {
    const listeners = process.listeners('warning');
    process.removeAllListeners('warning');
    process.on('warning', warning => {
        if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(warning.message)) return;
        if (listeners.length > 0) {
            for (const listener of listeners) listener(warning);
        } else {
            process.stderr.write(`${warning.stack ?? warning.message}\n`);
        }
    });
}

async function main(): Promise<void> {
    quietenSqliteWarning();
    let cfg: Config | 'help';
    try {
        cfg = parseArgs(process.argv.slice(2));
    } catch (err) {
        if (err instanceof UsageError) {
            process.stderr.write(`error: ${err.message}\n\n${USAGE}`);
            process.exit(2);
        }
        throw err;
    }

    if (cfg === 'help') {
        process.stdout.write(USAGE);
        return;
    }

    fs.mkdirSync(cfg.workspace, { recursive: true });

    const db = new Database(cfg.db);
    const pool = new AnalysisPool(db, cfg.threads);

    if (cfg.command === 'scan') {
        await runScan(cfg, db, pool);
        return;
    }

    const { server, handle } = createServer(cfg, db, pool);

    pool.on('analyzed', (e: AnalyzedEvent) => {
        handle.events.broadcast('analyzed', e);
        if (e.status === 'error') log(`analysis failed for script ${e.scriptId}`);
    });

    const requeued = pool.resume();
    if (requeued > 0) log(`re-queued ${requeued} script(s) left from a previous run`);

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, resolve);
    }).catch((err: NodeJS.ErrnoException) => {
        const msg = err.code === 'EADDRINUSE'
            ? `port ${(cfg as Config).port} is already in use — pass --port to choose another`
            : err.message;
        process.stderr.write(`error: ${msg}\n`);
        process.exit(1);
    });

    log(`listening on http://${cfg.host}:${cfg.port}`);
    log(`database  ${cfg.db}`);
    log(`workspace ${cfg.workspace}`);
    log(`workers   ${cfg.threads}`);

    const shutdown = async (signal: string) => {
        log(`${signal} received, shutting down`);
        await handle.close();
        await pool.shutdown();
        db.close();
        process.exit(0);
    };
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** Analyses a directory of JavaScript, prints what was found, and exits. */
async function runScan(cfg: Config, db: Database, pool: AnalysisPool): Promise<void> {
    log(`scanning ${cfg.scanDir}`);
    log(`database ${cfg.db}${cfg.force ? '  (--force: re-analysing known files)' : ''}`);

    const started = Date.now();
    try {
        let s;
        try {
            s = await scan(cfg, db, pool, log);
        } catch (err) {
            // A bad path is user error, not a crash — say so without a stack trace.
            process.stderr.write(`error: ${(err as Error).message}\n`);
            process.exitCode = 1;
            return;
        }
        const seconds = ((Date.now() - started) / 1000).toFixed(1);

        log(`done in ${seconds}s — ${s.analyzed} analysed, ${s.skippedDuplicate} skipped, ${s.errors} error(s)`);
        if (s.skippedTooLarge) log(`${s.skippedTooLarge} file(s) skipped for exceeding the size limit`);

        if (s.analyzed > 0) {
            const counts = db.severityCounts();
            const total = Object.values(counts).reduce((a, b) => a + b, 0);
            log(`database now holds ${total} finding(s): `
                + (['high', 'medium', 'info'].map(k => `${counts[k] ?? 0} ${k}`).join(', ')));
            log(`browse them in VS Code, or start the server with:  jsgrepper-server -d ${cfg.db}`);
        } else if (s.skippedDuplicate > 0) {
            log('nothing new — pass --force to re-analyse files already in the database');
        }
    } finally {
        await pool.shutdown();
        db.close();
    }
}

function log(msg: string): void {
    process.stdout.write(`[${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}

main().catch(err => {
    process.stderr.write(`fatal: ${(err as Error).stack ?? err}\n`);
    process.exit(1);
});

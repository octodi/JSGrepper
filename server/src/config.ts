import os from 'node:os';
import path from 'node:path';

export interface Config {
    /** `serve` runs the HTTP server; `scan` analyses a directory and exits. */
    command: 'serve' | 'scan';
    /** Directory to walk in scan mode. Defaults to the workspace. */
    scanDir?: string;
    /** Re-analyse files already present in the database. */
    force: boolean;
    /** HTTP listen port. */
    port: number;
    /** Address to bind. Loopback by default — captured traffic is sensitive. */
    host: string;
    /** Project database path. Separates data between engagements. */
    db: string;
    /** Number of concurrent analysis workers. */
    threads: number;
    /** Directory beautified sources are written to. */
    workspace: string;
}

export const DEFAULTS = {
    port: 7788,
    host: '127.0.0.1',
    db: 'default.jsg',
    workspace: '~/js-grepper'
} as const;

/** Largest source we will accept and analyse. Beyond this Babel costs more than the file is worth. */
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;

/** Wall-clock budget for a single analysis job before the worker is killed. */
export const ANALYSIS_TIMEOUT_MS = 15_000;

/** Ceiling on findings kept per script, so one pathological bundle cannot flood the database. */
export const MAX_FINDINGS_PER_SCRIPT = 500;

const USAGE = `
jsgrepper-server — analysis server for JS Grepper

Usage:
  jsgrepper-server [options]              Serve, and analyse what Burp streams in
  jsgrepper-server scan [dir] [options]   Analyse JavaScript already on disk, then exit

Options:
  -p, --port <n>        Port to listen on                  (default: ${DEFAULTS.port})
      --host <addr>     Address to bind                    (default: ${DEFAULTS.host})
  -d, --db <path>       Project database                   (default: ${DEFAULTS.db})
  -t, --threads <n>     Concurrent analysis workers        (default: half the CPU cores)
  -w, --workspace <dir> Where beautified sources are saved (default: ${DEFAULTS.workspace})
  -f, --force           Scan mode: re-analyse files already in the database
  -h, --help            Show this help

Each analysis worker parses a whole bundle in memory and can briefly hold several
hundred megabytes. Size --threads against available RAM, not just core count.

Scan mode defaults to the workspace, so re-running the whole captured corpus
after changing the extractors is:

  jsgrepper-server scan --force
`.trimStart();

class UsageError extends Error {}

export function parseArgs(argv: string[]): Config | 'help' {
    const cfg: Config = {
        command: 'serve',
        force: false,
        port: DEFAULTS.port,
        host: DEFAULTS.host,
        db: DEFAULTS.db,
        threads: Math.max(1, Math.floor(os.cpus().length / 2)),
        workspace: DEFAULTS.workspace
    };

    let start = 0;
    if (argv[0] === 'scan') {
        cfg.command = 'scan';
        start = 1;
        // An optional positional directory follows the subcommand.
        if (argv[1] !== undefined && !argv[1].startsWith('-')) {
            cfg.scanDir = argv[1];
            start = 2;
        }
    }

    for (let i = start; i < argv.length; i++) {
        const arg = argv[i]!;
        const next = () => {
            const v = argv[++i];
            if (v === undefined) throw new UsageError(`${arg} requires a value`);
            return v;
        };

        switch (arg) {
            case '-h': case '--help':
                return 'help';
            case '-p': case '--port':
                cfg.port = intArg(arg, next(), 1, 65535);
                break;
            case '--host':
                cfg.host = next();
                break;
            case '-d': case '--db':
                cfg.db = next();
                break;
            case '-t': case '--threads':
                cfg.threads = intArg(arg, next(), 1, 64);
                break;
            case '-w': case '--workspace':
                cfg.workspace = next();
                break;
            case '-f': case '--force':
                cfg.force = true;
                break;
            default:
                throw new UsageError(`unknown option: ${arg}`);
        }
    }

    cfg.workspace = expandHome(cfg.workspace);
    cfg.db = path.resolve(expandHome(cfg.db));
    // Scanning the workspace is the common case: it is where every capture lands.
    cfg.scanDir = path.resolve(cfg.scanDir ? expandHome(cfg.scanDir) : cfg.workspace);
    return cfg;
}

function intArg(flag: string, raw: string, min: number, max: number): number {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new UsageError(`${flag} must be an integer between ${min} and ${max}, got "${raw}"`);
    }
    return n;
}

/** Node does not expand ~ — the VS Code extension has the same helper for the same reason. */
export function expandHome(p: string): string {
    return p.replace(/^~($|\/|\\)/, os.homedir() + '$1');
}

export { USAGE, UsageError };

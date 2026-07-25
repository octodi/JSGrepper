import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { SCHEMA } from './schema.js';
import type { Finding } from '../analysis/types.js';

export type ScriptStatus = 'pending' | 'analyzing' | 'done' | 'degraded' | 'error';

export interface ScriptRow {
    id: number;
    sha256: string;
    host: string;
    page_host: string;
    path: string;
    url: string;
    size: number;
    disk_path: string;
    status: ScriptStatus;
    parse_error: string | null;
    first_seen: number;
    last_seen: number;
    analyzed_at: number | null;
}

export interface FindingRow {
    id: number;
    script_id: number;
    type: string;
    category: string;
    severity: string;
    value: string;
    line: number;
    col: number;
    end_line: number;
    end_col: number;
    snippet: string | null;
    created_at: number;
}

export interface NewScript {
    sha256: string;
    host: string;
    pageHost: string;
    path: string;
    url: string;
    size: number;
    diskPath: string;
}

export interface FindingQuery {
    host?: string;
    category?: string;
    type?: string;
    severity?: string;
    /** Full-text query against the extracted value. */
    q?: string;
    /** Only findings created after this epoch-ms timestamp. */
    since?: number;
    limit?: number;
    offset?: number;
}

/**
 * All database access lives on the main thread. Analysis workers are pure —
 * source in, findings out — which keeps SQLite single-writer and makes the
 * workers trivially testable in isolation.
 */
export class Database {
    private readonly db: DatabaseSync;
    private readonly stmts: {
        findBySha: StatementSync;
        insertScript: StatementSync;
        touchScript: StatementSync;
        insertUrl: StatementSync;
        setStatus: StatementSync;
        setAnalyzed: StatementSync;
        getScript: StatementSync;
        insertFinding: StatementSync;
        deleteFindings: StatementSync;
        pending: StatementSync;
        resetStale: StatementSync;
    };

    constructor(path: string) {
        this.db = new DatabaseSync(path);
        this.db.exec('PRAGMA journal_mode = WAL');
        this.db.exec('PRAGMA synchronous = NORMAL');
        this.db.exec('PRAGMA foreign_keys = ON');
        this.db.exec('PRAGMA busy_timeout = 5000');
        this.db.exec(SCHEMA);

        this.stmts = {
            findBySha: this.db.prepare('SELECT * FROM scripts WHERE sha256 = ?'),
            insertScript: this.db.prepare(`
                INSERT INTO scripts (sha256, host, page_host, path, url, size, disk_path, status, first_seen, last_seen)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`),
            touchScript: this.db.prepare('UPDATE scripts SET last_seen = ? WHERE id = ?'),
            insertUrl: this.db.prepare(`
                INSERT INTO script_urls (script_id, url, host, page_host, seen_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(script_id, url) DO UPDATE SET seen_at = excluded.seen_at`),
            setStatus: this.db.prepare('UPDATE scripts SET status = ? WHERE id = ?'),
            setAnalyzed: this.db.prepare(
                'UPDATE scripts SET status = ?, parse_error = ?, analyzed_at = ? WHERE id = ?'),
            getScript: this.db.prepare('SELECT * FROM scripts WHERE id = ?'),
            insertFinding: this.db.prepare(`
                INSERT INTO findings
                    (script_id, type, category, severity, value, line, col, end_line, end_col, snippet, fingerprint, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(fingerprint) DO NOTHING`),
            deleteFindings: this.db.prepare('DELETE FROM findings WHERE script_id = ?'),
            pending: this.db.prepare(`SELECT * FROM scripts WHERE status IN ('pending', 'analyzing') ORDER BY id`),
            resetStale: this.db.prepare(`UPDATE scripts SET status = 'pending' WHERE status = 'analyzing'`)
        };
    }

    // ── scripts ───────────────────────────────────────────────────────────────

    findBySha(sha256: string): ScriptRow | undefined {
        return this.stmts.findBySha.get(sha256) as ScriptRow | undefined;
    }

    getScript(id: number): ScriptRow | undefined {
        return this.stmts.getScript.get(id) as ScriptRow | undefined;
    }

    insertScript(s: NewScript): number {
        const now = Date.now();
        const res = this.stmts.insertScript.run(
            s.sha256, s.host, s.pageHost, s.path, s.url, s.size, s.diskPath, now, now);
        const id = Number(res.lastInsertRowid);
        this.recordUrl(id, s.url, s.host, s.pageHost);
        return id;
    }

    /** Records another sighting of an already-known body. */
    recordSighting(id: number, url: string, host: string, pageHost: string): void {
        this.stmts.touchScript.run(Date.now(), id);
        this.recordUrl(id, url, host, pageHost);
    }

    private recordUrl(id: number, url: string, host: string, pageHost: string): void {
        this.stmts.insertUrl.run(id, url, host, pageHost, Date.now());
    }

    setStatus(id: number, status: ScriptStatus): void {
        this.stmts.setStatus.run(status, id);
    }

    /** Re-queues scripts left mid-flight by a crash or restart. */
    resetStale(): number {
        return Number(this.stmts.resetStale.run().changes);
    }

    pendingScripts(): ScriptRow[] {
        return this.stmts.pending.all() as unknown as ScriptRow[];
    }

    /**
     * Replaces a script's findings atomically. Re-analysis is idempotent: the old
     * rows go, the new ones land, and the FTS index follows via triggers.
     */
    saveFindings(scriptId: number, findings: Finding[], status: ScriptStatus, parseError?: string): void {
        const now = Date.now();
        this.db.exec('BEGIN');
        try {
            this.stmts.deleteFindings.run(scriptId);
            for (const f of findings) {
                const fingerprint = createHash('sha256')
                    .update(`${scriptId}\0${f.type}\0${f.value}\0${f.line}\0${f.col}`)
                    .digest('hex');
                this.stmts.insertFinding.run(
                    scriptId, f.type, f.category, f.severity, f.value,
                    f.line, f.col, f.endLine, f.endCol, f.snippet ?? null,
                    fingerprint, now);
            }
            this.stmts.setAnalyzed.run(status, parseError ?? null, now, scriptId);
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
    }

    // ── queries ───────────────────────────────────────────────────────────────

    listScripts(host?: string): ScriptRow[] {
        const sql = host
            ? 'SELECT * FROM scripts WHERE page_host = ? ORDER BY last_seen DESC'
            : 'SELECT * FROM scripts ORDER BY last_seen DESC';
        const stmt = this.db.prepare(sql);
        return (host ? stmt.all(host) : stmt.all()) as unknown as ScriptRow[];
    }

    listFindings(query: FindingQuery): (FindingRow & { disk_path: string; page_host: string })[] {
        const where: string[] = [];
        const params: (string | number)[] = [];

        if (query.q) {
            where.push('f.id IN (SELECT rowid FROM findings_fts WHERE findings_fts MATCH ?)');
            params.push(ftsQuery(query.q));
        }
        if (query.host)     { where.push('s.page_host = ?'); params.push(query.host); }
        if (query.category) { where.push('f.category = ?');  params.push(query.category); }
        if (query.type)     { where.push('f.type = ?');      params.push(query.type); }
        if (query.severity) { where.push('f.severity = ?');  params.push(query.severity); }
        if (query.since)    { where.push('f.created_at > ?'); params.push(query.since); }

        const limit = Math.min(query.limit ?? 1000, 5000);
        const offset = query.offset ?? 0;

        const sql = `
            SELECT f.*, s.disk_path, s.page_host
            FROM findings f
            JOIN scripts s ON s.id = f.script_id
            ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
            ORDER BY
                CASE f.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                f.created_at DESC
            LIMIT ? OFFSET ?`;

        return this.db.prepare(sql).all(...params, limit, offset) as unknown as
            (FindingRow & { disk_path: string; page_host: string })[];
    }

    listHosts(): { host: string; scripts: number; findings: number; last_seen: number }[] {
        return this.db.prepare(`
            SELECT s.page_host AS host,
                   COUNT(DISTINCT s.id) AS scripts,
                   COUNT(f.id)          AS findings,
                   MAX(s.last_seen)     AS last_seen
            FROM scripts s
            LEFT JOIN findings f ON f.script_id = s.id
            GROUP BY s.page_host
            ORDER BY last_seen DESC`).all() as unknown as
            { host: string; scripts: number; findings: number; last_seen: number }[];
    }

    stats(): Record<string, number> {
        const row = this.db.prepare(`
            SELECT
                (SELECT COUNT(*) FROM scripts)                              AS scripts,
                (SELECT COUNT(*) FROM findings)                             AS findings,
                (SELECT COUNT(*) FROM scripts WHERE status = 'pending')     AS pending,
                (SELECT COUNT(*) FROM scripts WHERE status = 'analyzing')   AS analyzing,
                (SELECT COUNT(*) FROM scripts WHERE status = 'error')       AS errors,
                (SELECT COUNT(*) FROM scripts WHERE status = 'degraded')    AS degraded,
                (SELECT COUNT(DISTINCT page_host) FROM scripts)             AS hosts
        `).get() as Record<string, number>;
        return row;
    }

    /** Counts per severity, for the tree's badge labels. */
    severityCounts(host?: string): Record<string, number> {
        const sql = `
            SELECT f.severity AS severity, COUNT(*) AS n
            FROM findings f JOIN scripts s ON s.id = f.script_id
            ${host ? 'WHERE s.page_host = ?' : ''}
            GROUP BY f.severity`;
        const stmt = this.db.prepare(sql);
        const rows = (host ? stmt.all(host) : stmt.all()) as unknown as { severity: string; n: number }[];
        return Object.fromEntries(rows.map(r => [r.severity, r.n]));
    }

    close(): void {
        this.db.close();
    }
}

/**
 * Turns user input into a safe FTS5 MATCH expression. Everything is quoted as a
 * phrase so that stray `"`, `*`, `NEAR` and friends cannot break the query.
 */
function ftsQuery(raw: string): string {
    const terms = raw.trim().split(/\s+/).filter(Boolean).slice(0, 16);
    if (terms.length === 0) return '""';
    return terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}

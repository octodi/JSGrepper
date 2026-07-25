/**
 * Schema is kept inline rather than as a .sql file so that `tsc` alone produces a
 * runnable dist/ with no asset-copying step.
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS scripts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    sha256      TEXT    NOT NULL UNIQUE,
    host        TEXT    NOT NULL,
    page_host   TEXT    NOT NULL,
    path        TEXT    NOT NULL,
    url         TEXT    NOT NULL,
    size        INTEGER NOT NULL,
    disk_path   TEXT    NOT NULL,
    status      TEXT    NOT NULL DEFAULT 'pending',
    parse_error TEXT,
    first_seen  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL,
    analyzed_at INTEGER
);

-- One body can be served from many URLs (cache busting, CDN mirrors, shared bundles).
-- The script row is the canonical body; every sighting lands here.
CREATE TABLE IF NOT EXISTS script_urls (
    script_id INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
    url       TEXT    NOT NULL,
    host      TEXT    NOT NULL,
    page_host TEXT    NOT NULL,
    seen_at   INTEGER NOT NULL,
    PRIMARY KEY (script_id, url)
);

CREATE TABLE IF NOT EXISTS findings (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    script_id   INTEGER NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
    type        TEXT    NOT NULL,
    category    TEXT    NOT NULL,
    severity    TEXT    NOT NULL,
    value       TEXT    NOT NULL,
    line        INTEGER NOT NULL,
    col         INTEGER NOT NULL,
    end_line    INTEGER NOT NULL,
    end_col     INTEGER NOT NULL,
    snippet     TEXT,
    fingerprint TEXT    NOT NULL UNIQUE,
    created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scripts_page_host ON scripts(page_host);
CREATE INDEX IF NOT EXISTS idx_scripts_status    ON scripts(status);
CREATE INDEX IF NOT EXISTS idx_findings_script   ON findings(script_id);
CREATE INDEX IF NOT EXISTS idx_findings_type     ON findings(type);
CREATE INDEX IF NOT EXISTS idx_findings_category ON findings(category);
CREATE INDEX IF NOT EXISTS idx_findings_severity ON findings(severity);
CREATE INDEX IF NOT EXISTS idx_findings_created  ON findings(created_at);

-- External-content FTS index over the extracted values, backing ?q= search.
-- Default unicode61 tokenisation on purpose: it splits '/api/v1/me' into
-- api·v1·me, so searching "api/v1/me", "v1" or "me" all hit. Adding '/' to
-- tokenchars would index the whole path as one opaque token and make every
-- partial search miss.
CREATE VIRTUAL TABLE IF NOT EXISTS findings_fts USING fts5(
    value,
    content='findings',
    content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS findings_ai AFTER INSERT ON findings BEGIN
    INSERT INTO findings_fts(rowid, value) VALUES (new.id, new.value);
END;

CREATE TRIGGER IF NOT EXISTS findings_ad AFTER DELETE ON findings BEGIN
    INSERT INTO findings_fts(findings_fts, rowid, value) VALUES ('delete', old.id, old.value);
END;
`;

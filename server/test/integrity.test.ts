import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analysis/pipeline.js';
import { store, toSafeFilename, uniquePath } from '../src/storage/files.js';
import { Database } from '../src/db/index.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'jsg-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('line/col integrity', () => {
    /**
     * The contract that everything else depends on: a finding's coordinates must
     * address the file the server *wrote*, not the source it received. Minified
     * input is one enormous line, so if analysis ever ran on the raw bytes every
     * finding would collapse to line 1 and no jump-to would work.
     */
    it('maps findings onto the beautified file the server wrote', () => {
        const minified =
            'const A="/api",V="v2";const u=A+"/"+V+"/users";' +
            'const k="AKIAIOSFODNN7EXAMPLE";fetch(u,{method:"POST"});' +
            'localStorage.setItem("authToken",k);eval(x);';
        expect(minified.split('\n')).toHaveLength(1);

        const stored = store(tmp, 'example.test', '/app.min.js', minified, 'https://example.test/app.min.js');
        const onDisk = readFileSync(stored.diskPath, 'utf8');
        const lines = onDisk.split('\n');

        expect(lines.length).toBeGreaterThan(5);

        const { findings } = analyze(onDisk);
        expect(findings.length).toBeGreaterThan(3);

        for (const f of findings) {
            expect(f.line).toBeGreaterThan(0);
            expect(f.line).toBeLessThanOrEqual(lines.length);
        }

        // Spot-check the anchors that can be matched literally.
        const aws = findings.find(f => f.type === 'secret.aws.access-key')!;
        expect(lines[aws.line - 1]).toContain('AKIAIOSFODNN7EXAMPLE');

        const storage = findings.find(f => f.type === 'client.storage.local.write')!;
        expect(lines[storage.line - 1]).toContain('localStorage.setItem');

        const evalHit = findings.find(f => f.type === 'sink.eval')!;
        expect(lines[evalHit.line - 1]).toContain('eval(');
    });

    it('records the provenance header without shifting reported lines', () => {
        const stored = store(tmp, 'hdr.test', '/h.js', 'const k="AKIAIOSFODNN7EXAMPLE";', 'https://hdr.test/h.js');
        const onDisk = readFileSync(stored.diskPath, 'utf8');
        expect(onDisk).toContain('// Source  : https://hdr.test/h.js');

        const hit = analyze(onDisk).findings.find(f => f.type === 'secret.aws.access-key')!;
        expect(onDisk.split('\n')[hit.line - 1]).toContain('AKIAIOSFODNN7EXAMPLE');
    });
});

describe('resilience', () => {
    it('still finds credentials in a file that will not parse', () => {
        const broken = 'function ( { const nope = ;;; \n const k = "AKIAIOSFODNN7EXAMPLE"; \n }}}(((';
        const r = analyze(broken);
        expect(r.status).toBe('degraded');
        expect(r.parseError).toBeTruthy();
        expect(r.findings.some(f => f.type === 'secret.aws.access-key')).toBe(true);
    });

    it('survives deeply nested concatenation without blowing the stack', () => {
        const chain = Array.from({ length: 2000 }, (_, i) => `"p${i}"`).join('+');
        expect(() => analyze(`const x = ${chain};`)).not.toThrow();
    });

    it('returns nothing rather than throwing on an empty source', () => {
        expect(analyze('').findings).toHaveLength(0);
    });
});

describe('false positives', () => {
    /**
     * A real minified library should be almost silent. This is the regression
     * that catches an over-eager extractor before it reaches a user's sidebar.
     */
    it('stays quiet on a real minified bundle', () => {
        const bundle = readFileSync(
            new URL('../node_modules/js-beautify/js/lib/beautifier.min.js', import.meta.url), 'utf8');
        const { findings } = analyze(bundle);
        const loud = findings.filter(f => f.severity !== 'info');
        expect(loud.length, `unexpected findings: ${loud.map(f => f.type).join(', ')}`).toBeLessThan(5);
        expect(findings.filter(f => f.category === 'secret')).toHaveLength(0);
    });

    it('caps repeats of the same value', () => {
        const repeated = Array.from({ length: 50 }, () => 'fetch("/api/v1/ping");').join('\n');
        const hits = analyze(repeated).findings.filter(f => f.type === 'call.fetch');
        expect(hits.length).toBeLessThanOrEqual(10);
    });
});

describe('storage naming', () => {
    it('strips query strings and forces a .js suffix', () => {
        expect(toSafeFilename('/static/app.js?v=1.2.3')).toBe('app.js');
        expect(toSafeFilename('/bundle')).toBe('bundle.js');
        expect(toSafeFilename('/a/b/')).toBe('index.js');
    });

    it('sanitises traversal attempts out of the filename', () => {
        const name = toSafeFilename('/../../etc/passwd');
        expect(name).not.toContain('/');
        expect(name).not.toContain('..');
    });

    it('never overwrites an existing capture', () => {
        const a = store(tmp, 'dup.test', '/same.js', 'var a=1;', 'https://dup.test/same.js');
        const b = store(tmp, 'dup.test', '/same.js', 'var b=2;', 'https://dup.test/same.js');
        expect(b.diskPath).not.toBe(a.diskPath);
        expect(uniquePath(a.diskPath)).not.toBe(a.diskPath);
    });
});

describe('database', () => {
    const db = new Database(path.join(tmp, 'test.jsg'));

    it('round-trips a script and its findings', () => {
        const id = db.insertScript({
            sha256: 'a'.repeat(64), host: 'cdn.x.test', pageHost: 'x.test',
            path: '/a.js', url: 'https://cdn.x.test/a.js', size: 10,
            diskPath: path.join(tmp, 'a.js')
        });

        db.saveFindings(id, [{
            type: 'secret.aws.access-key', category: 'secret', severity: 'high',
            value: 'AKIAIOSFODNN7EXAMPLE', line: 3, col: 10, endLine: 3, endCol: 30
        }], 'done');

        const found = db.listFindings({ host: 'x.test' });
        expect(found).toHaveLength(1);
        expect(found[0]!.value).toBe('AKIAIOSFODNN7EXAMPLE');
        expect(found[0]!.line).toBe(3);
        expect(db.getScript(id)!.status).toBe('done');
    });

    it('deduplicates by content hash and records the extra URL', () => {
        const existing = db.findBySha('a'.repeat(64));
        expect(existing).toBeDefined();
        db.recordSighting(existing!.id, 'https://mirror.x.test/a.js', 'mirror.x.test', 'x.test');
        expect(db.listScripts('x.test')).toHaveLength(1);
    });

    it('re-analysis replaces findings rather than duplicating them', () => {
        const id = db.findBySha('a'.repeat(64))!.id;
        db.saveFindings(id, [{
            type: 'call.fetch', category: 'call', severity: 'medium',
            value: 'GET /api/v1/me', line: 5, col: 0, endLine: 5, endCol: 20
        }], 'done');
        const found = db.listFindings({ host: 'x.test' });
        expect(found).toHaveLength(1);
        expect(found[0]!.type).toBe('call.fetch');
    });

    it('supports full-text search over extracted values', () => {
        expect(db.listFindings({ q: 'api/v1/me' }).length).toBeGreaterThan(0);
        expect(db.listFindings({ q: 'nothingmatchesthis' })).toHaveLength(0);
    });

    it('does not let punctuation in a search term break the FTS query', () => {
        for (const q of ['"', 'a OR b', 'NEAR(', '*', 'a" OR "b']) {
            expect(() => db.listFindings({ q })).not.toThrow();
        }
    });
});

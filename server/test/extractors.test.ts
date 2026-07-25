import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/analysis/pipeline.js';
import type { Finding } from '../src/analysis/types.js';

const fixture = (name: string) =>
    readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

const planted = fixture('planted.js');
const plantedLines = planted.split('\n');
const result = analyze(planted);

/** All findings of a type, or the single one when a type appears once. */
const byType = (type: string): Finding[] => result.findings.filter(f => f.type === type);
const one = (type: string): Finding => {
    const hits = byType(type);
    expect(hits, `expected exactly one ${type}`).toHaveLength(1);
    return hits[0]!;
};

describe('pipeline', () => {
    it('parses the fixture without falling back to degraded mode', () => {
        expect(result.status).toBe('done');
        expect(result.parseError).toBeUndefined();
    });

    it('reports every finding at a line that exists in the analysed source', () => {
        for (const f of result.findings) {
            expect(f.line, `${f.type} line out of range`).toBeGreaterThan(0);
            expect(f.line).toBeLessThanOrEqual(plantedLines.length);
            expect(f.endLine).toBeGreaterThanOrEqual(f.line);
            expect(f.col).toBeGreaterThanOrEqual(0);
        }
    });
});

describe('secrets', () => {
    it.each([
        ['secret.aws.access-key', 'AKIAIOSFODNN7EXAMPLE'],
        ['secret.gcp.api-key', 'AIzaSyD-1234567890abcdefghijklmnopqrstu'],
        ['secret.github.token', 'ghp_1234567890abcdefghijklmnopqrstuvwxyzAB'],
        // Concatenated for the same reason as in the fixture: the literal form
        // trips GitHub's secret scanner on push.
        ['secret.stripe.key', 'sk_live_' + 'abcdefghijklmnop1234567890']
    ])('finds %s', (type, value) => {
        expect(one(type).value).toBe(value);
    });

    it('verifies a JWT by decoding its header rather than trusting the shape', () => {
        expect(one('secret.jwt').value).toMatch(/^eyJhbGciOiJIUzI1NiI/);
        // A dot-separated base64-ish string whose header is not JSON must not match.
        const decoy = analyze('const x = "eyJnotjsonatall.eyJalsonotjson.signaturehere";');
        expect(decoy.findings.filter(f => f.type === 'secret.jwt')).toHaveLength(0);
    });

    it('finds a credential-shaped name bound to a high-entropy value', () => {
        expect(one('secret.generic').value).toContain('clientSecret');
    });

    it('rejects placeholders bound to credential-shaped names', () => {
        const values = result.findings.map(f => f.value).join('\n');
        expect(values).not.toContain('changeme');
        expect(values).not.toContain('YOUR_API_KEY_HERE');
        expect(values).not.toContain('xxxxxxxxxxxx');
        expect(values).not.toContain('not-a-secret');
    });

    it('does not treat an ordinary config object as an HTTP header map', () => {
        // `config.apiKey` must not surface as a leaked Authorization header.
        const headers = byType('schema.http.auth-header');
        expect(headers).toHaveLength(1);
        expect(headers[0]!.value).toContain('Authorization');
    });
});

describe('string resolution', () => {
    it('reassembles a route split across concatenation', () => {
        expect(result.findings.some(f => f.value === '/api/v2/users')).toBe(true);
    });

    it('reassembles a route built with Array.join', () => {
        expect(result.findings.some(f => f.value === '/rest/v1/admin/info')).toBe(true);
    });

    it('folds a const binding inside a template literal', () => {
        expect(result.findings.some(f => f.value === '/api/v3/search?q=test&limit=10')).toBe(true);
    });

    it('decodes atob() payloads', () => {
        const r = analyze('const u = atob("aHR0cHM6Ly9hcGkudGVzdC92MS9hZG1pbg==");');
        expect(r.findings.some(f => f.value === 'https://api.test/v1/admin')).toBe(true);
    });

    it('keeps placeholders visible when a template cannot be resolved', () => {
        const r = analyze('function f(id){ return fetch(`/api/v2/users/${id}/roles`); }');
        expect(r.findings.some(f => f.value.includes('${id}'))).toBe(true);
    });

    it('does not resolve a purely numeric expression into a string finding', () => {
        const r = analyze('const n = 1 + 2 + 3;');
        expect(r.findings).toHaveLength(0);
    });
});

describe('routes and paths', () => {
    it('classifies versioned API routes separately from plain paths', () => {
        expect(byType('api-route.versioned').length).toBeGreaterThanOrEqual(3);
        expect(byType('path.absolute').length).toBeGreaterThan(0);
    });

    it('flags interesting file extensions', () => {
        expect(one('path.file.sql').value).toBe('/downloads/db-dump.sql');
        expect(one('path.file.yaml').value).toBe('/config/settings.yaml');
    });

    it.each([
        ['a mime type', 'application/json'],
        ['an aspect ratio', '16/9'],
        ['a node_modules path', '/node_modules/react/index.js'],
        ['a spec URL', 'http://www.w3.org/2000/svg']
    ])('filters out %s', (_label, noise) => {
        expect(result.findings.map(f => f.value)).not.toContain(noise);
    });
});

describe('crypto', () => {
    it('finds a PEM private key block', () => {
        expect(one('crypto.private-key.rsa').severity).toBe('high');
    });
});

describe('graphql', () => {
    it('finds a named query with its operation name', () => {
        expect(one('graphql.query').value).toBe('query GetUser');
    });

    it('ignores JavaScript that merely uses the word query', () => {
        const r = analyze('const query = { a: 1 }; function mutation() { return {}; }');
        expect(r.findings.filter(f => f.category === 'graphql')).toHaveLength(0);
    });
});

describe('http calls', () => {
    it('resolves the fetch target and method together', () => {
        expect(one('call.fetch').value).toBe('POST /api/v2/users');
    });

    it('reads the jQuery ajax URL out of the options object', () => {
        expect(one('call.jquery.ajax').value).toBe('GET /api/v1/legacy');
    });

    it('recognises xhr.open by argument shape', () => {
        expect(one('call.xhr.open').value).toBe('DELETE /api/v2/session');
    });

    it('does not match methods inherited from Object.prototype', () => {
        // A plain-object lookup table would report every one of these.
        const r = analyze('a.hasOwnProperty("x"); b.toString(); c.constructor(); d.valueOf();');
        expect(r.findings.filter(f => f.category === 'call')).toHaveLength(0);
    });
});

describe('client behaviour', () => {
    it('captures the storage key, not just the call', () => {
        expect(one('client.storage.local.write').value).toBe('localStorage["authToken"]');
    });

    it('singles out a wildcard postMessage target', () => {
        expect(one('client.postmessage.wildcard-target').severity).toBe('medium');
    });

    it('finds the message listener and cookie access', () => {
        expect(byType('client.message-listener')).toHaveLength(1);
        expect(byType('client.cookie')).toHaveLength(1);
    });
});

describe('sinks', () => {
    it('finds eval and innerHTML assignment', () => {
        expect(byType('sink.eval')).toHaveLength(1);
        expect(byType('sink.inner-html')).toHaveLength(1);
    });

    it('rates a javascript: URL assignment as high', () => {
        expect(one('sink.dangerous-scheme').severity).toBe('high');
    });
});

describe('postMessage handlers', () => {
    // Shape taken from a real bundle: the handler is assigned to a property
    // rather than registered with addEventListener, and drives navigation from
    // the message payload.
    const propertyStyle = `
        n.onPostMessage = function (e) {
            switch (e.data.type) {
                case l.f.Popup:
                    var o = t.all.find(function (e) { return 'babka' === e.name });
                    window.open(o.url, 'popup', 'width=600');
                    break;
                case l.f.Login:
                    window.parent.location.href = e.data.loginUri;
                    break;
            }
        }`;

    const validated = `
        window.addEventListener('message', function (ev) {
            if (ev.origin !== 'https://trusted.example') return;
            document.getElementById('x').innerHTML = ev.data.html;
        });`;

    const find = (src: string, type: string) => analyze(src).findings.filter(f => f.type === type);

    it('detects a handler assigned to an onmessage-style property', () => {
        const hits = find(propertyStyle, 'client.message-listener');
        expect(hits).toHaveLength(1);
        expect(hits[0]!.value).toContain('n.onPostMessage');
    });

    it('enumerates the accepted message protocol', () => {
        const hit = find(propertyStyle, 'client.message-listener')[0]!;
        expect(hit.value).toContain('type');
        expect(hit.value).toContain('loginUri');
    });

    it('ignores reads from a nested function that shadows the event parameter', () => {
        // The inner `function (e) { return 'babka' === e.name }` must not
        // contribute `name` to the message protocol.
        expect(find(propertyStyle, 'client.message-listener')[0]!.value).not.toContain('name');
    });

    it('flags a handler that never validates the sender', () => {
        expect(find(propertyStyle, 'client.message-listener.no-origin-check')).toHaveLength(1);
        expect(find(validated, 'client.message-listener.no-origin-check')).toHaveLength(0);
    });

    it('traces message data into a navigation sink', () => {
        const hits = find(propertyStyle, 'client.message-to-sink');
        expect(hits).toHaveLength(1);
        expect(hits[0]!.value).toBe('e.data.loginUri → window.parent.location.href');
        expect(hits[0]!.severity).toBe('high');
    });

    it('rates a tainted sink lower when the handler validates the sender', () => {
        const hits = find(validated, 'client.message-to-sink');
        expect(hits).toHaveLength(1);
        expect(hits[0]!.severity).toBe('medium');
    });

    it('follows a named handler reference back to its body', () => {
        const src = `
            function onMessage(e) { window.location.href = e.data.next; }
            window.addEventListener('message', onMessage);`;
        const listener = find(src, 'client.message-listener');
        expect(listener).toHaveLength(1);
        expect(listener[0]!.value).toContain('next');
        expect(find(src, 'client.message-to-sink')).toHaveLength(1);
    });

    it('never claims a missing origin check for a handler it could not read', () => {
        // `handler` is not defined in this file, so its body is unknown —
        // reporting "never checks event.origin" would be an unfounded claim.
        const src = `window.addEventListener('message', handler);`;
        expect(find(src, 'client.message-listener')).toHaveLength(1);
        expect(find(src, 'client.message-listener.no-origin-check')).toHaveLength(0);
    });

    it('reports navigation sinks even when the value is dynamic', () => {
        const nav = find(propertyStyle, 'sink.navigation').map(f => f.value);
        expect(nav).toContain('window.parent.location.href = e.data.loginUri');
        expect(nav.some(v => v.startsWith('window.open('))).toBe(true);
    });
});

describe('message dispatch tables', () => {
    // Bundled apps rarely call addEventListener directly — they register a
    // routing table with a framework helper, as this (real-world) shape does.
    const router = `
        return mt(a.id, u, {
            CONFIRM: {
                onMessage: function ({ confirmationId: e, callbackData: n }) { return t(e, n) }
            },
            OPEN_EXTERNAL_SCRIPT: {
                onMessage: yt(function ({ scriptInfo: e, scriptUrl: t }) { return load(e, t) })
            },
            ON_UPDATE_DATA_CALLED: {
                responseAction: "ON_UPDATE_DATA_CALLED",
                onMessage: yt(function (t) { return ht(kt(t.updatedData)) })
            }
        })`;

    const routes = (src: string) =>
        analyze(src).findings.filter(f => f.type === 'client.message-route');

    it('extracts every route in the table', () => {
        expect(routes(router).map(f => f.value)).toEqual([
            'CONFIRM {confirmationId, callbackData}',
            'OPEN_EXTERNAL_SCRIPT {scriptInfo, scriptUrl}',
            'ON_UPDATE_DATA_CALLED {updatedData}'
        ]);
    });

    it('sees through a wrapped handler', () => {
        // `onMessage: yt(function (…) {…})` — the function is an argument.
        expect(routes(router).some(f => f.value.startsWith('OPEN_EXTERNAL_SCRIPT'))).toBe(true);
    });

    it('recovers fields from a non-destructured parameter', () => {
        expect(routes(router).find(f => f.value.startsWith('ON_UPDATE_DATA_CALLED'))!.value)
            .toContain('updatedData');
    });

    it.each([
        ['a numeric enum',   'const S = { PENDING: 1, ACTIVE: 2, CLOSED: 3 };'],
        ['a string enum',    'const E = { GET: "get", POST: "post", PUT: "put" };'],
        ['action creators',  'const A = { ADD_TODO: function (x) { return x }, DEL_TODO: function (x) { return x } };'],
        ['a reducer map',    'const R = { SET_USER: (s, a) => s, CLEAR_USER: (s, a) => s, RESET: (s, a) => s };'],
        ['a config table',   'const C = { MAX_SIZE: { value: 10 }, MIN_SIZE: { value: 1 }, STEP: { value: 2 } };']
    ])('does not mistake %s for a router', (_label, src) => {
        expect(routes(src)).toHaveLength(0);
    });

    it('requires more than one route before reporting a table', () => {
        expect(routes('x({ ONLY_ONE: { onMessage: function (a) { return a } } })')).toHaveLength(0);
    });
});

describe('navigation sink false positives', () => {
    const values = (src: string) => analyze(src).findings.map(f => f.value);

    it('ignores a local variable named location', () => {
        // The TypeScript compiler does this hundreds of times.
        expect(values('function f(){ let location = a; location = location.parent; }'))
            .not.toContain('location = location.parent');
    });

    it('ignores an HTTP Location response header', () => {
        expect(values('proxyRes.headers.location = u.toString();').join())
            .not.toContain('headers.location');
    });

    it('ignores a bare open() that is not window.open', () => {
        expect(analyze('const fd = open(path, flags);').findings
            .filter(f => f.type === 'sink.navigation')).toHaveLength(0);
    });

    it('still catches an explicit window navigation', () => {
        expect(analyze('window.top.location.href = next;').findings
            .some(f => f.type === 'sink.navigation')).toBe(true);
    });
});

describe('framework and schemas', () => {
    it('finds Angular registrations through a chained module call', () => {
        expect(one('framework.angular.controller').value).toBe('controller CheckoutCtrl');
        expect(one('framework.angular.factory').value).toBe('factory PaymentService');
    });

    it('finds a guarded route definition', () => {
        expect(one('schema.route').value).toBe('route /admin/settings [guarded]');
        expect(byType('schema.route.guard')).toHaveLength(1);
    });
});

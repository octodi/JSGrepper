import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/analysis/pipeline.js';

/**
 * Coverage of the published jswzl extractor grid.
 *
 * `fixtures/coverage.js` carries exactly one case per advertised feature, so a
 * failure here means a capability we claim to have has regressed — which is a
 * different and more serious thing than an individual extractor test failing.
 */
const source = readFileSync(
    fileURLToPath(new URL('./fixtures/coverage.js', import.meta.url)), 'utf8');

const result = analyze(source);
const types = new Set(result.findings.map(f => f.type));

const covers = (type: string) => types.has(type);

describe('jswzl feature grid', () => {
    it('parses the coverage fixture', () => {
        expect(result.status).toBe('done');
    });

    describe('string expressions', () => {
        it.each([
            ['AWS keys',            'secret.aws.access-key'],
            ['GCP keys',            'secret.gcp.api-key'],
            ['key name',            'secret.generic'],
            ['base64 encoded',      'secret.base64'],
            ['JWT',                 'secret.jwt'],
            ['GUID',                'secret.guid']
        ])('secrets: %s', (_label, type) => expect(covers(type)).toBe(true));

        it.each([
            ['path',             'path.absolute'],
            ['query string',     'path.query'],
            ['API path',         'api-route.api'],
            ['API version path', 'api-route.versioned']
        ])('paths: %s', (_label, type) => expect(covers(type)).toBe(true));

        it.each([
            ['query',        'graphql.query'],
            ['mutation',     'graphql.mutation'],
            ['subscription', 'graphql.subscription'],
            ['fragment',     'graphql.fragment']
        ])('graphql: %s', (_label, type) => expect(covers(type)).toBe(true));

        it.each(['xml', 'zip', 'md', 'csv', 'js', 'yaml'])(
            'extensions: .%s', ext => expect(covers(`path.file.${ext}`)).toBe(true));

        it.each([
            ['certificates',        'crypto.certificate'],
            ['public keys',         'crypto.public-key'],
            ['private keys',        'crypto.private-key.rsa'],
            ['EC private keys',     'crypto.private-key.ec'],
            ['OpenSSH private keys','crypto.private-key.openssh'],
            ['certificate requests','crypto.csr'],
            ['PGP public blocks',   'crypto.pgp.public'],
            ['PGP private blocks',  'crypto.pgp.private']
        ])('crypto: %s', (_label, type) => expect(covers(type)).toBe(true));
    });

    describe('call patterns', () => {
        it.each([
            ['fetch',            'call.fetch'],
            ['generic HTTP',     'call.axios'],
            ['XHR',              'call.xhr.open'],
            ['jQuery ajax call', 'call.jquery.ajax']
        ])('%s', (_label, type) => expect(covers(type)).toBe(true));

        it.each([
            'controller', 'module', 'service', 'factory',
            'directive', 'constant', 'component'
        ])('angular: %s', kind => expect(covers(`framework.angular.${kind}`)).toBe(true));

        it('angular: when route', () => {
            // Reached through dependency injection, so it carries no `angular.`
            // root and has to be matched on argument shape.
            expect(covers('framework.angular.when-route')).toBe(true);
            expect(result.findings.find(f => f.type === 'framework.angular.when-route')!.value)
                .toBe('when /admin/panel');
        });
    });

    describe('client behaviour', () => {
        it.each([
            ['cookie',           'client.cookie'],
            ['local storage',    'client.storage.local.write'],
            ['session storage',  'client.storage.session.read'],
            ['message listener', 'client.message-listener'],
            ['postMessage',      'client.postmessage.wildcard-target']
        ])('%s', (_label, type) => expect(covers(type)).toBe(true));

        it('covers both addEventListener and onmessage registrations', () => {
            const listeners = result.findings.filter(f => f.type === 'client.message-listener');
            expect(listeners.length).toBeGreaterThanOrEqual(2);
            expect(listeners.some(f => f.value.includes('addEventListener'))).toBe(true);
            expect(listeners.some(f => f.value.includes('onmessage'))).toBe(true);
        });
    });

    describe('object schemas', () => {
        it.each([
            ['fetch HTTP options', 'schema.http.options'],
            ['jQuery ajax options', 'schema.jquery.ajax']
        ])('%s', (_label, type) => expect(covers(type)).toBe(true));
    });
});

describe('base64 secrets', () => {
    it('reports the decoded text, not the blob', () => {
        const hit = result.findings.find(f => f.type === 'secret.base64')!;
        expect(hit.value).toContain('NiceTryButThisIsASecretValueEncodedInBase64');
    });

    it('unwraps a credential hidden inside base64', () => {
        const wrapped = Buffer.from('AKIAIOSFODNN7EXAMPLE').toString('base64');
        const found = analyze(`const x = "${wrapped}";`).findings;
        expect(found.some(f => f.type === 'secret.aws.access-key.base64')).toBe(true);
        expect(found.find(f => f.type === 'secret.aws.access-key.base64')!.severity).toBe('high');
    });

    it.each([
        ['an inline PNG',      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk'],
        ['a short word',       'dGVzdA=='],
        ['unpadded noise',     'SomeIdentifierNameThatIsNotBase64AtAll'],
        ['a hex digest',       'a3f5c8e91b2d4f6a8c0e2b4d6f8a0c2e4b6d8f0a2c4e6b8d0f2a4c6e8b0d2f4']
    ])('ignores %s', (_label, value) => {
        expect(analyze(`const x = "${value}";`).findings
            .filter(f => f.type === 'secret.base64')).toHaveLength(0);
    });
});

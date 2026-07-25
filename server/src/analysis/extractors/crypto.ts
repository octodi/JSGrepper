import type { Finding, Severity } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';

const PEM = /-----BEGIN ([A-Z][A-Z0-9 ]{2,40})-----/g;

/**
 * A private key in shipped client-side JavaScript is always worth stopping on.
 * Keyed by PEM label lifted from the source, so this must be a Map — see the
 * note in sinks.ts about inherited Object.prototype members.
 */
const KIND = new Map<string, { type: string; severity: Severity }>([
    ['RSA PRIVATE KEY',        { type: 'crypto.private-key.rsa',       severity: 'high' }],
    ['DSA PRIVATE KEY',        { type: 'crypto.private-key.dsa',       severity: 'high' }],
    ['EC PRIVATE KEY',         { type: 'crypto.private-key.ec',        severity: 'high' }],
    ['PRIVATE KEY',            { type: 'crypto.private-key',           severity: 'high' }],
    ['ENCRYPTED PRIVATE KEY',  { type: 'crypto.private-key.encrypted', severity: 'high' }],
    ['OPENSSH PRIVATE KEY',    { type: 'crypto.private-key.openssh',   severity: 'high' }],
    ['PGP PRIVATE KEY BLOCK',  { type: 'crypto.pgp.private',           severity: 'high' }],
    ['PGP PUBLIC KEY BLOCK',   { type: 'crypto.pgp.public',            severity: 'info' }],
    ['CERTIFICATE',            { type: 'crypto.certificate',           severity: 'medium' }],
    ['TRUSTED CERTIFICATE',    { type: 'crypto.certificate',           severity: 'medium' }],
    ['X509 CERTIFICATE',       { type: 'crypto.certificate',           severity: 'medium' }],
    ['CERTIFICATE REQUEST',    { type: 'crypto.csr',                   severity: 'medium' }],
    ['NEW CERTIFICATE REQUEST',{ type: 'crypto.csr',                   severity: 'medium' }],
    ['PUBLIC KEY',             { type: 'crypto.public-key',            severity: 'info' }],
    ['RSA PUBLIC KEY',         { type: 'crypto.public-key',            severity: 'info' }]
]);

/** `ssh-rsa AAAA…` authorized_keys form, which carries no PEM armour. */
const SSH_PUBLIC = /\b(ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp\d+)\s+AAAA[0-9A-Za-z+/=]{20,}/g;

export const crypto: Extractor = {
    name: 'crypto',
    category: 'crypto',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const s of ctx.c.strings) {
            if (s.partial) continue;

            PEM.lastIndex = 0;
            for (const m of s.value.matchAll(PEM)) {
                const label = m[1]!.trim();
                const kind = KIND.get(label);
                if (!kind) continue;
                out.push(finding(kind.type, 'crypto', kind.severity, `-----BEGIN ${label}-----`, s, ctx));
            }

            SSH_PUBLIC.lastIndex = 0;
            for (const m of s.value.matchAll(SSH_PUBLIC)) {
                out.push(finding('crypto.ssh.public-key', 'crypto', 'info', truncate(m[0]), s, ctx));
            }
        }

        return out;
    }
};

function truncate(v: string): string {
    return v.length > 120 ? v.slice(0, 120) + '…' : v;
}

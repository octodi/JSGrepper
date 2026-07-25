import type { Finding, Severity } from '../types.js';
import { entropy, finding, type Extractor, type ExtractorContext } from './base.js';

interface Pattern {
    type: string;
    severity: Severity;
    re: RegExp;
    /** Optional second-stage check to kill structurally-similar false positives. */
    verify?: (match: string) => boolean;
}

/**
 * Vendor-shaped credentials. These are matched against string *literals* pulled
 * from the AST rather than raw file text, which is what makes them usable — the
 * same regexes over a minified bundle's bytes would drown in identifier noise.
 */
const PATTERNS: Pattern[] = [
    { type: 'secret.aws.access-key',    severity: 'high',   re: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g },
    { type: 'secret.gcp.api-key',       severity: 'high',   re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
    { type: 'secret.google.oauth',      severity: 'high',   re: /\bGOCSPX-[0-9A-Za-z_-]{20,40}\b/g },
    { type: 'secret.github.token',      severity: 'high',   re: /\bgh[pousr]_[0-9A-Za-z]{36,255}\b/g },
    { type: 'secret.slack.token',       severity: 'high',   re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
    { type: 'secret.slack.webhook',     severity: 'high',   re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/+]{20,}/g },
    { type: 'secret.stripe.key',        severity: 'high',   re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
    { type: 'secret.stripe.publishable', severity: 'info',  re: /\bpk_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
    { type: 'secret.sendgrid.key',      severity: 'high',   re: /\bSG\.[0-9A-Za-z_-]{20,}\.[0-9A-Za-z_-]{20,}\b/g },
    { type: 'secret.twilio.key',        severity: 'high',   re: /\bSK[0-9a-fA-F]{32}\b/g },
    { type: 'secret.twilio.sid',        severity: 'medium', re: /\bAC[0-9a-fA-F]{32}\b/g },
    { type: 'secret.npm.token',         severity: 'high',   re: /\bnpm_[0-9A-Za-z]{36}\b/g },
    { type: 'secret.mailgun.key',       severity: 'high',   re: /\bkey-[0-9a-f]{32}\b/g },
    { type: 'secret.square.token',      severity: 'high',   re: /\b(?:sq0atp|sq0csp|EAAA)[0-9A-Za-z_-]{22,}\b/g },
    { type: 'secret.jwt',               severity: 'high',   re: /\beyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{4,}\b/g, verify: isJwt },
    { type: 'secret.basic-auth-url',    severity: 'high',   re: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s:@]+@[^/\s]+/gi },
    { type: 'secret.guid',              severity: 'info',   re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi }
];

/** Names that mark a value as credential-shaped, for the generic pass. */
const SECRET_NAME = /(?:^|[._-])(?:api[_-]?key|apikey|secret|secrets|passwd|password|pwd|token|auth|authorization|credential|bearer|private[_-]?key|access[_-]?key|client[_-]?secret|session[_-]?key|signing[_-]?key|encryption[_-]?key)(?:$|[._-])|^(?:apikey|secret|password|token|auth)$/i;

/** Names that look secret-ish but never hold one. */
const SECRET_NAME_EXEMPT = /(?:type|name|label|field|placeholder|error|message|prompt|title|url|path|route|endpoint|header|param|key(?:board|code)|regex|pattern|class|id)$/i;

/**
 * Values that match a secret's shape but are documentation, examples or UI text.
 * This list does most of the work of keeping the `secret` category trustworthy.
 */
const PLACEHOLDER = /^(?:x{3,}|\*{3,}|\.{3,}|-{3,}|0+|1234\d*|test|demo|example|sample|dummy|fake|none|null|nil|undefined|true|false|changeme|placeholder|redacted|your[_-]?\w*|my[_-]?\w*|insert[_-]?\w*|enter[_-]?\w*|add[_-]?your\w*|<[^>]*>|\{\{.*\}\}|\$\{.*\}|%[a-z_]+%)$/i;

const PLACEHOLDER_SUBSTRING = /(?:your[_-]?(?:api|key|token|secret)|xxxxxxxx|placeholder|replace[_-]?me|change[_-]?me|example\.com|lorem ipsum|<%=|\{\{)/i;

export const secrets: Extractor = {
    name: 'secrets',
    category: 'secret',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        // Vendor patterns run over every resolved literal. Partial template
        // sketches are skipped — `${key}` is not a credential.
        for (const s of ctx.c.strings) {
            if (s.partial) continue;
            for (const p of PATTERNS) {
                p.re.lastIndex = 0;
                for (const m of s.value.matchAll(p.re)) {
                    const hit = m[0];
                    if (p.verify && !p.verify(hit)) continue;
                    if (isPlaceholder(hit)) continue;
                    out.push(finding(p.type, 'secret', p.severity, hit, s, ctx));
                }
            }
        }

        // Base64 blobs. Decoding first is what makes this worth having: a
        // credential wrapped in base64 is reported as the credential it is,
        // and the blob itself only surfaces when it decodes to real text.
        for (const s of ctx.c.strings) {
            if (s.partial) continue;
            const decoded = decodeBase64Blob(s.value);
            if (decoded === null) continue;

            let matchedVendor = false;
            for (const p of PATTERNS) {
                p.re.lastIndex = 0;
                for (const m of decoded.matchAll(p.re)) {
                    if (p.verify && !p.verify(m[0])) continue;
                    if (isPlaceholder(m[0])) continue;
                    matchedVendor = true;
                    out.push(finding(`${p.type}.base64`, 'secret', p.severity,
                        `${m[0]} (base64-encoded)`, s, ctx));
                }
            }

            if (!matchedVendor) {
                out.push(finding('secret.base64', 'secret',
                    CREDENTIAL_WORD.test(decoded) ? 'medium' : 'info',
                    `${truncate(decoded)} (decoded from base64)`, s, ctx));
            }
        }

        // Generic pass: a credential-shaped *name* bound to a random-looking value.
        // Requiring both halves is what keeps this from firing on every long string.
        for (const n of ctx.c.named) {
            const leaf = n.name.split('.').pop() ?? n.name;
            if (!SECRET_NAME.test(leaf) || SECRET_NAME_EXEMPT.test(leaf)) continue;
            if (!looksSecret(n.value)) continue;
            out.push(finding('secret.generic', 'secret', 'medium', `${leaf} = ${n.value}`, n, ctx));
        }

        return out;
    }
};

/** Words that make a decoded blob worth more than a passing glance. */
const CREDENTIAL_WORD = /\b(?:password|passwd|secret|api[_-]?key|token|bearer|authorization|credential|private[_-]?key|access[_-]?key)\b/i;

/** Canonical base64: no whitespace, correct padding, long enough to hold something. */
const BASE64_BLOB = /^[A-Za-z0-9+/]{24,4096}={0,2}$/;

/**
 * Decodes a base64 literal, or returns null when it is not really base64 or
 * does not decode to text.
 *
 * The printability check is what keeps inline images, fonts and compiled assets
 * — which are valid base64 and extremely common in bundles — out of the results.
 */
function decodeBase64Blob(value: string): string | null {
    if (value.length % 4 !== 0 || !BASE64_BLOB.test(value)) return null;

    let decoded: string;
    try {
        decoded = Buffer.from(value, 'base64').toString('utf8');
    } catch {
        return null;
    }
    if (decoded.length < 8) return null;

    const printable = decoded.replace(/[^\x20-\x7e\t\n\r]/g, '').length;
    if (printable / decoded.length < 0.9) return null;

    // Decoded text with no structure and no words is almost certainly a hash or
    // a binary blob that happened to survive the printability check.
    if (!/[\s/:={}."@-]/.test(decoded) && !/[a-z]{4}/i.test(decoded)) return null;

    return decoded;
}

function truncate(v: string): string {
    return v.length > 100 ? v.slice(0, 100) + '…' : v;
}

/** A JWT's first segment must decode to JSON carrying an `alg`. */
function isJwt(match: string): boolean {
    const header = match.split('.')[0];
    if (!header) return false;
    try {
        const json = Buffer.from(header, 'base64url').toString('utf8');
        const obj = JSON.parse(json) as Record<string, unknown>;
        return typeof obj === 'object' && obj !== null && 'alg' in obj;
    } catch {
        return false;
    }
}

function isPlaceholder(value: string): boolean {
    return PLACEHOLDER.test(value) || PLACEHOLDER_SUBSTRING.test(value);
}

/**
 * Screens a value bound to a secret-shaped name. Length, character mix and
 * entropy together separate a real key from `password: "required"`.
 */
function looksSecret(value: string): boolean {
    if (value.length < 12 || value.length > 512) return false;
    if (isPlaceholder(value)) return false;
    // Prose, markup and paths are not credentials.
    if (/\s/.test(value)) return false;
    if (/^(?:https?|data|blob|javascript):/i.test(value)) return false;
    if (value.startsWith('/') || value.startsWith('./') || value.startsWith('#')) return false;
    if (/^[a-z]+([A-Z][a-z]+)+$/.test(value)) return false;          // camelCase identifier
    if (/^[a-z0-9]+(?:[._-][a-z0-9]+)+$/i.test(value) && entropy(value) < 3.2) return false; // dotted.name
    // Needs a mix of character classes, as random keys do.
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(value)).length;
    if (classes < 2) return false;
    return entropy(value) >= 3.4;
}

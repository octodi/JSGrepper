import type { Finding } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';
import type { StringHit } from '../collect.js';

/**
 * Routes and paths — the highest-volume category, so almost all of this file is
 * about *not* reporting things. A shipped bundle is full of slash-bearing
 * strings (mime types, CSS, dates, regex fragments) that are not endpoints.
 */

/** A segment that marks a string as an API surface rather than an asset path. */
const API_SEGMENT = /(?:^|\/)(?:api|apis|rest|restapi|graphql|gql|rpc|jsonrpc|odata|svc|services?)(?:\/|$)/i;
const VERSIONED = /(?:^|\/)v\d+(?:\.\d+)?(?:\/|$)/i;
const GRAPHQL_ENDPOINT = /(?:^|\/)(?:graphql|gql)(?:\/|$|\?)/i;

/** Extensions worth surfacing when they show up in a path. */
const INTERESTING_EXT = /\.(xml|ya?ml|csv|md|zip|tar|gz|sql|bak|old|env|config|conf|ini|log|txt|pem|key|p12|pfx|jks|war|jar|swp|json|m?js|cjs)(?:$|\?|#)/i;

const MIME_TYPE = /^(?:application|text|image|audio|video|font|multipart|message|model|chemical|x-[\w-]+)\//i;

/** Fragments that mean "this is not a path" wherever they appear. */
const NOT_A_PATH = /[\s<>{};"'`\\]|\/\*|\*\/|^\/\/(?![^/])/;

/** `1/2`, `24/7`, `w/e`, `and/or`, `n/a` and similar prose. */
const PROSE_SLASH = /^(?:\d+\/\d+|[a-z]{1,3}\/[a-z]{1,3})$/i;

export const paths: Extractor = {
    name: 'paths',
    category: 'api-route',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const s of ctx.c.strings) {
            const value = s.value;
            if (value.length < 5 || value.length > 2048) continue;

            // Placeholders are allowed through here: `${base}/api/v2/users` still
            // names a route even though the origin is dynamic.
            const probe = value.replace(/\$\{[^}]*\}/g, 'X');
            if (NOT_A_PATH.test(probe)) continue;

            const url = asUrl(value);
            if (url) {
                emitUrl(out, s, url, ctx);
                continue;
            }

            if (!isPathLike(probe)) continue;
            emitPath(out, s, value, probe, ctx);
        }

        return out;
    }
};

function emitUrl(out: Finding[], s: StringHit, url: URL, ctx: ExtractorContext): void {
    const routeType = classifyRoute(url.pathname + url.search);
    if (routeType) {
        out.push(finding(routeType, 'api-route', 'medium', s.value, s, ctx));
    } else {
        out.push(finding('path.url', 'path', 'info', s.value, s, ctx));
    }
    emitExtension(out, s, url.pathname, ctx);
}

function emitPath(out: Finding[], s: StringHit, value: string, probe: string, ctx: ExtractorContext): void {
    const routeType = classifyRoute(probe);
    if (routeType) {
        out.push(finding(routeType, 'api-route', 'medium', value, s, ctx));
    } else if (probe.includes('?') && /[?&][\w.-]+=/.test(probe)) {
        out.push(finding('path.query', 'path', 'info', value, s, ctx));
    } else {
        out.push(finding('path.absolute', 'path', 'info', value, s, ctx));
    }
    emitExtension(out, s, value, ctx);
}

function emitExtension(out: Finding[], s: StringHit, value: string, ctx: ExtractorContext): void {
    const m = INTERESTING_EXT.exec(value);
    if (m) out.push(finding(`path.file.${m[1]!.toLowerCase()}`, 'path', 'info', s.value, s, ctx));
}

function classifyRoute(p: string): string | null {
    if (GRAPHQL_ENDPOINT.test(p)) return 'api-route.graphql';
    if (API_SEGMENT.test(p)) return VERSIONED.test(p) ? 'api-route.versioned' : 'api-route.api';
    if (VERSIONED.test(p) && countSegments(p) >= 2) return 'api-route.versioned';
    return null;
}

function asUrl(value: string): URL | null {
    if (!/^https?:\/\//i.test(value)) return null;
    try {
        const u = new URL(value);
        return u.hostname ? u : null;
    } catch {
        return null;
    }
}

/**
 * Accepts absolute paths only. Relative candidates like `api/users` are far more
 * often a bundler chunk name or a prose fragment than a route, so they are left
 * to the call-site extractors, which have real context.
 */
function isPathLike(p: string): boolean {
    if (!p.startsWith('/')) return false;
    if (p.startsWith('//')) return false;              // protocol-relative or comment
    if (MIME_TYPE.test(p.slice(1))) return false;
    if (PROSE_SLASH.test(p)) return false;
    if (!/^[\w~%!$&'()*+,;=:@./?#-]+$/.test(p.slice(1))) return false;

    // A single short segment with no extension is almost always not a route —
    // unless it carries a query string, which makes it a request target.
    if (countSegments(p) < 2 && !/\.\w{2,5}$/.test(p) && !hasQuery(p)) return false;
    return true;
}

function hasQuery(p: string): boolean {
    return /\?[\w.\-[\]]+=/.test(p);
}

function countSegments(p: string): number {
    return p.split('?')[0]!.split('/').filter(Boolean).length;
}

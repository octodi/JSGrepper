import type { Finding } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';

/**
 * Object literals that describe requests or routes. jswzl calls these "object
 * schemas": structures that define behaviour rather than hold data — HTTP
 * options, route tables, and the headers that go with them.
 */

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

const AJAX_COMPANIONS = ['type', 'dataType', 'contentType', 'success', 'error', 'complete', 'beforeSend', 'crossDomain'];
const FETCH_COMPANIONS = ['headers', 'body', 'credentials', 'mode', 'cache', 'redirect', 'referrerPolicy'];
const ROUTE_COMPANIONS = ['component', 'redirectTo', 'children', 'canActivate', 'loadChildren', 'pathMatch', 'templateUrl', 'controller', 'resolve'];

export const schemas: Extractor = {
    name: 'schemas',
    category: 'schema',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const obj of ctx.c.objects) {
            const p = obj.props;

            // ── route definitions ────────────────────────────────────────────
            if (p.has('path') && ROUTE_COMPANIONS.some(k => p.has(k))) {
                const path = p.get('path') ?? '<dynamic>';
                const guards = p.has('canActivate') ? ' [guarded]' : '';
                out.push(finding('schema.route', 'schema', 'medium', `route ${path}${guards}`, obj, ctx));

                if (p.has('canActivate')) {
                    out.push(finding('schema.route.guard', 'schema', 'info',
                        `canActivate on ${path}`, obj, ctx));
                }
                continue;
            }

            // ── request options ──────────────────────────────────────────────
            const url = p.get('url');
            const method = (p.get('method') ?? p.get('type') ?? '').toUpperCase();
            const isAjax = p.has('url') && AJAX_COMPANIONS.some(k => p.has(k));
            // A bare options object carrying no URL adds nothing over the call
            // site that receives it, which http-calls already reports.
            const isFetch = p.has('url')
                && (HTTP_METHODS.has(method) || FETCH_COMPANIONS.filter(k => p.has(k)).length >= 2);

            // Skip when neither the verb nor the target resolved — "REQUEST
            // <dynamic>" tells a tester nothing they did not already know.
            if ((isAjax || isFetch) && (url || HTTP_METHODS.has(method))) {
                const verb = HTTP_METHODS.has(method) ? method : 'REQUEST';
                out.push(finding(
                    isAjax ? 'schema.jquery.ajax' : 'schema.http.options',
                    'schema', 'medium',
                    `${verb} ${url ?? '<dynamic>'}`, obj, ctx));
            }

            // ── hardcoded credentials in headers ─────────────────────────────
            if (isHeaderMap(obj.contextKey)) {
                for (const [key, value] of p) {
                    if (!AUTH_HEADER.test(key)) continue;
                    if (!value || value.length < 8 || isPlaceholder(value)) continue;
                    const credentialLike = /^(?:bearer|basic|token|jwt)\s+\S{8,}|^[\w-]{16,}$/i.test(value);
                    out.push(finding('schema.http.auth-header', 'schema',
                        credentialLike ? 'high' : 'medium',
                        `${key}: ${truncate(value)}`, obj, ctx));
                }
            }
        }

        return out;
    }
};

const AUTH_HEADER = /^(?:authorization|proxy-authorization|x-api-key|x-auth-token|x-access-token|api-key|auth-token)$/i;

/**
 * Only treat an object as HTTP headers when it is bound to a headers-shaped
 * name. Without this, any config object with an `apiKey` field would be
 * reported as a leaked header — the single biggest false-positive source here.
 */
function isHeaderMap(contextKey: string | null): boolean {
    if (!contextKey) return false;
    return /^(?:headers?|requestHeaders|defaultHeaders|commonHeaders|extraHeaders)$/i.test(contextKey)
        || /\.headers?$/i.test(contextKey);
}

const PLACEHOLDER = /^(?:x{3,}|\*{3,}|<[^>]*>|\{\{.*\}\}|\$\{.*\}|your[_-]?\w*|insert[_-]?\w*|enter[_-]?\w*|changeme|placeholder|redacted|token|secret|none|null)$/i;

function isPlaceholder(v: string): boolean {
    return PLACEHOLDER.test(v) || /your[_-]?(?:api|key|token|secret)|placeholder|replace[_-]?me/i.test(v);
}

function truncate(v: string): string {
    return v.length > 80 ? v.slice(0, 80) + '…' : v;
}

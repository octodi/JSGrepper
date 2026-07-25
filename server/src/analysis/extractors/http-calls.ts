import type { Finding } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';
import type { CallHit } from '../collect.js';

/**
 * HTTP and Ajax sinks. A call site is worth more than the bare URL string it
 * contains: it tells you the method, the library, and where to look when the
 * URL itself is assembled dynamically.
 */

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT']);

interface Matcher {
    type: string;
    /** Which argument holds the URL, if any. */
    urlArg?: number;
    /** Fixed HTTP method implied by the call itself. */
    method?: string;
}

/**
 * Matched against the last one or two segments of the dotted callee. A Map, not
 * an object literal — these keys come from the analysed source, and an object
 * would match every `x.constructor()` and `x.toString()` call in the bundle.
 */
const BY_TAIL = new Map<string, Matcher>([
    ['fetch',                { type: 'call.fetch', urlArg: 0 }],
    ['axios',                { type: 'call.axios', urlArg: 0 }],
    ['axios.get',            { type: 'call.axios', urlArg: 0, method: 'GET' }],
    ['axios.post',           { type: 'call.axios', urlArg: 0, method: 'POST' }],
    ['axios.put',            { type: 'call.axios', urlArg: 0, method: 'PUT' }],
    ['axios.patch',          { type: 'call.axios', urlArg: 0, method: 'PATCH' }],
    ['axios.delete',         { type: 'call.axios', urlArg: 0, method: 'DELETE' }],
    ['axios.head',           { type: 'call.axios', urlArg: 0, method: 'HEAD' }],
    ['axios.request',        { type: 'call.axios', urlArg: 0 }],
    ['$.ajax',               { type: 'call.jquery.ajax', urlArg: 0 }],
    ['jQuery.ajax',          { type: 'call.jquery.ajax', urlArg: 0 }],
    ['$.get',                { type: 'call.jquery.ajax', urlArg: 0, method: 'GET' }],
    ['$.post',               { type: 'call.jquery.ajax', urlArg: 0, method: 'POST' }],
    ['$.getJSON',            { type: 'call.jquery.ajax', urlArg: 0, method: 'GET' }],
    ['$.getScript',          { type: 'call.jquery.ajax', urlArg: 0, method: 'GET' }],
    ['jQuery.get',           { type: 'call.jquery.ajax', urlArg: 0, method: 'GET' }],
    ['jQuery.post',          { type: 'call.jquery.ajax', urlArg: 0, method: 'POST' }],
    ['jQuery.getJSON',       { type: 'call.jquery.ajax', urlArg: 0, method: 'GET' }],
    ['navigator.sendBeacon', { type: 'call.beacon', urlArg: 0 }],
    ['new WebSocket',        { type: 'call.websocket', urlArg: 0 }],
    ['new EventSource',      { type: 'call.eventsource', urlArg: 0 }],
    // Angular's $http, still common in the apps that ship jQuery.
    ['$http.get',            { type: 'call.angular.http', urlArg: 0, method: 'GET' }],
    ['$http.post',           { type: 'call.angular.http', urlArg: 0, method: 'POST' }],
    ['$http.put',            { type: 'call.angular.http', urlArg: 0, method: 'PUT' }],
    ['$http.delete',         { type: 'call.angular.http', urlArg: 0, method: 'DELETE' }],
    ['$http.jsonp',          { type: 'call.angular.http', urlArg: 0, method: 'GET' }],
    ['http.get',             { type: 'call.angular.http', urlArg: 0, method: 'GET' }],
    ['http.post',            { type: 'call.angular.http', urlArg: 0, method: 'POST' }],
    ['http.put',             { type: 'call.angular.http', urlArg: 0, method: 'PUT' }],
    ['http.delete',          { type: 'call.angular.http', urlArg: 0, method: 'DELETE' }]
]);

export const httpCalls: Extractor = {
    name: 'http-calls',
    category: 'call',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const call of ctx.c.calls) {
            const matcher = BY_TAIL.get(tail(call.callee, 2)) ?? BY_TAIL.get(tail(call.callee, 1));
            if (matcher) {
                out.push(finding(matcher.type, 'call', 'medium', describe(call, matcher), call, ctx));
                continue;
            }

            // `xhr.open("POST", "/api/session")` — identified by its argument
            // shape, since the receiver is always a local variable.
            if (tail(call.callee, 1) === 'open' && call.args.length >= 2) {
                const method = call.args[0];
                if (method && HTTP_METHODS.has(method.toUpperCase())) {
                    const url = call.args[1];
                    out.push(finding('call.xhr.open', 'call', 'medium',
                        `${method.toUpperCase()} ${url ?? '<dynamic>'}`, call, ctx));
                }
            }
        }

        return out;
    }
};

function describe(call: CallHit, m: Matcher): string {
    // `$.ajax({url: "/x"})` and `axios({url: "/x"})` put the target in the
    // options object rather than a positional argument.
    const url = (m.urlArg !== undefined ? call.args[m.urlArg] : null)
        ?? call.options?.get('url')
        ?? null;
    const method = m.method ?? methodFromOptions(call);
    const target = url ?? '<dynamic>';
    return method ? `${method} ${target}` : `${call.callee}(${target})`;
}

/** `fetch(url, { method: "POST" })` — the verb lives in the options object. */
function methodFromOptions(call: CallHit): string | null {
    const m = call.options?.get('method') ?? call.options?.get('type');
    if (m && HTTP_METHODS.has(m.toUpperCase())) return m.toUpperCase();
    return null;
}

function tail(callee: string, n: number): string {
    const parts = callee.split('.');
    return parts.length <= n ? callee : parts.slice(-n).join('.');
}

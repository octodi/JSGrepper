import type { Finding } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';

/**
 * Browser-side state and cross-origin messaging: where the app keeps its tokens,
 * and how it talks to other origins. The storage *key* is the useful part —
 * knowing an app writes `auth.refreshToken` to localStorage tells you where to look.
 */

const STORAGE_OPS = new Set(['setItem', 'getItem', 'removeItem', 'key']);

export const clientApis: Extractor = {
    name: 'client-apis',
    category: 'client-behavior',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const call of ctx.c.calls) {
            const parts = call.callee.split('.');
            const method = parts.at(-1) ?? '';
            const receiver = parts.at(-2) ?? '';

            if (STORAGE_OPS.has(method) && (receiver === 'localStorage' || receiver === 'sessionStorage')) {
                const kind = receiver === 'localStorage' ? 'local' : 'session';
                const key = call.args[0];
                out.push(finding(
                    `client.storage.${kind}.${method === 'setItem' ? 'write' : 'read'}`,
                    'client-behavior', 'medium',
                    key ? `${receiver}["${key}"]` : `${receiver}.${method}(<dynamic>)`,
                    call, ctx));
                continue;
            }

            if (method === 'postMessage') {
                // A wildcard target origin leaks the message to any listener that
                // can get a handle on the window — worth calling out on its own.
                const target = call.args[1];
                if (target === '*') {
                    out.push(finding('client.postmessage.wildcard-target', 'client-behavior', 'medium',
                        `${call.callee}(…, "*")`, call, ctx));
                } else {
                    out.push(finding('client.postmessage', 'client-behavior', 'info',
                        target ? `${call.callee}(…, "${target}")` : call.callee, call, ctx));
                }
                continue;
            }

            // `addEventListener("message", …)` is reported from the messageHandlers
            // bucket below, which knows what the handler actually does.
            if (method === 'addEventListener' && call.args[0] === 'message') continue;

            if (receiver === 'indexedDB' && method === 'open') {
                out.push(finding('client.indexeddb', 'client-behavior', 'info',
                    call.args[0] ? `indexedDB.open("${call.args[0]}")` : 'indexedDB.open(…)', call, ctx));
                continue;
            }

            if (receiver === 'clipboard' && (method === 'writeText' || method === 'readText')) {
                out.push(finding('client.clipboard', 'client-behavior', 'info', call.callee, call, ctx));
            }
        }

        // A dispatch table is the window's message protocol: every type it
        // accepts and the payload each one takes.
        for (const route of ctx.c.messageRoutes) {
            const fields = route.fields.length ? ` {${route.fields.join(', ')}}` : '';
            out.push(finding('client.message-route', 'client-behavior', 'medium',
                `${route.type}${fields}`, route, ctx));
        }

        for (const h of ctx.c.messageHandlers) {
            // The protocol the window accepts is the useful part — it tells you
            // what to send, not merely that something is listening.
            const protocol = h.dataFields.length
                ? ` accepts data.{${h.dataFields.join(', ')}}`
                : '';
            out.push(finding('client.message-listener', 'client-behavior', 'medium',
                `${h.registration}${protocol}`, h, ctx));

            // A handler that never reads event.origin or event.source will act on
            // a message from any page holding a reference to this window. Only
            // claim this when the body was actually inspected.
            if (h.analyzed && !h.validatesSender) {
                out.push(finding('client.message-listener.no-origin-check', 'client-behavior', 'medium',
                    `${h.registration} never checks event.origin`, h, ctx));
            }

            // Message payload flowing straight into a navigation or markup sink.
            for (const sink of h.taintedSinks) {
                out.push(finding('client.message-to-sink', 'client-behavior',
                    h.validatesSender ? 'medium' : 'high',
                    `${sink.valueText} → ${sink.target}`, sink, ctx));
            }
        }

        for (const m of ctx.c.members) {
            if (m.text === 'document.cookie' || m.text.endsWith('.document.cookie')) {
                out.push(finding('client.cookie', 'client-behavior', 'medium', 'document.cookie', m, ctx));
                continue;
            }
            if (m.text === 'document.domain') {
                out.push(finding('client.document-domain', 'client-behavior', 'medium', 'document.domain', m, ctx));
                continue;
            }
            // Direct property access — `localStorage.token` rather than getItem().
            const direct = /^(?:window\.)?(localStorage|sessionStorage)\.([A-Za-z_$][\w$]*)$/.exec(m.text);
            if (direct && !STORAGE_OPS.has(direct[2]!) && direct[2] !== 'length' && direct[2] !== 'clear') {
                const kind = direct[1] === 'localStorage' ? 'local' : 'session';
                out.push(finding(`client.storage.${kind}.read`, 'client-behavior', 'medium', m.text, m, ctx));
            }
        }

        return out;
    }
};

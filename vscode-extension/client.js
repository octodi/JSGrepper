// @ts-check
'use strict';

const http  = require('http');
const https = require('https');
const { URL } = require('url');

/**
 * Thin HTTP + SSE client for the JS Grepper analysis server.
 *
 * Deliberately dependency-free so the extension stays a drop-in .vsix with no
 * npm install step, matching how the rest of this extension is built.
 */
class ServerClient {
    /** @param {() => string} getBaseUrl resolved lazily so settings changes take effect */
    constructor(getBaseUrl) {
        this.getBaseUrl = getBaseUrl;
        /** @type {import('http').ClientRequest|null} */
        this._stream = null;
        /** @type {NodeJS.Timeout|null} */
        this._retry = null;
        this._retryDelay = 1000;
        this._closed = false;
        /** @type {{[event: string]: ((data: any) => void)[]}} */
        this._handlers = {};
    }

    /** @param {string} event @param {(data: any) => void} fn */
    on(event, fn) {
        (this._handlers[event] = this._handlers[event] || []).push(fn);
        return this;
    }

    /** @param {string} event @param {any} data */
    _emit(event, data) {
        for (const fn of this._handlers[event] || []) {
            try { fn(data); } catch (e) { /* a bad handler must not kill the stream */ }
        }
    }

    // ── REST ──────────────────────────────────────────────────────────────────

    /**
     * @param {string} path
     * @param {Record<string, string|number|undefined>} [query]
     * @returns {Promise<any>}
     */
    get(path, query) {
        const url = new URL(path, this.getBaseUrl());
        for (const [k, v] of Object.entries(query || {})) {
            if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
        }

        return new Promise((resolve, reject) => {
            const mod = url.protocol === 'https:' ? https : http;
            const req = mod.get(url, { timeout: 10000 }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', chunk => { body += chunk; });
                res.on('end', () => {
                    if ((res.statusCode || 0) >= 400) {
                        reject(new Error(`server returned ${res.statusCode}`));
                        return;
                    }
                    try { resolve(JSON.parse(body)); }
                    catch (e) { reject(new Error('server sent malformed JSON')); }
                });
            });
            req.on('timeout', () => { req.destroy(new Error('request timed out')); });
            req.on('error', reject);
        });
    }

    // ── SSE ───────────────────────────────────────────────────────────────────

    /**
     * Subscribes to the server's event stream and keeps it alive across drops.
     * Emits 'connected' / 'disconnected' alongside the server's own events.
     */
    connect() {
        this._closed = false;
        this._openStream();
    }

    _openStream() {
        if (this._closed) return;

        let url;
        try {
            url = new URL('/api/v1/events', this.getBaseUrl());
        } catch (e) {
            this._emit('disconnected', 'invalid server URL');
            return;
        }

        const mod = url.protocol === 'https:' ? https : http;
        const req = mod.get(url, { headers: { Accept: 'text/event-stream' } }, res => {
            if (res.statusCode !== 200) {
                res.resume();
                this._scheduleRetry(`server returned ${res.statusCode}`);
                return;
            }

            this._retryDelay = 1000;
            this._emit('connected', null);

            let buffer = '';
            res.setEncoding('utf8');
            res.on('data', chunk => {
                buffer += chunk;
                // Events are terminated by a blank line; anything after the last
                // one is a partial event and stays buffered.
                let split;
                while ((split = buffer.indexOf('\n\n')) !== -1) {
                    this._dispatch(buffer.slice(0, split));
                    buffer = buffer.slice(split + 2);
                }
            });
            res.on('end', () => this._scheduleRetry('stream closed'));
            res.on('error', err => this._scheduleRetry(err.message));
        });

        req.on('error', err => this._scheduleRetry(err.message));
        this._stream = req;
    }

    /** @param {string} block */
    _dispatch(block) {
        let event = 'message';
        let data = '';
        for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
            // lines starting with ':' are keepalive comments — ignored
        }
        if (!data) return;
        try { this._emit(event, JSON.parse(data)); } catch (e) { /* ignore malformed frame */ }
    }

    /** @param {string} reason */
    _scheduleRetry(reason) {
        if (this._closed) return;
        this._emit('disconnected', reason);

        if (this._retry) clearTimeout(this._retry);
        this._retry = setTimeout(() => this._openStream(), this._retryDelay);
        // Back off to a half-minute so a server that is simply not running does
        // not generate a connection attempt every second all day.
        this._retryDelay = Math.min(this._retryDelay * 2, 30000);
    }

    /** Forces an immediate reconnect, resetting any backoff. */
    reconnect() {
        this.close();
        this._retryDelay = 1000;
        this.connect();
    }

    close() {
        this._closed = true;
        if (this._retry) { clearTimeout(this._retry); this._retry = null; }
        if (this._stream) { this._stream.destroy(); this._stream = null; }
    }
}

module.exports = { ServerClient };

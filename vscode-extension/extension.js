// @ts-check
'use strict';

const vscode = require('vscode');
const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const { ServerClient } = require('./client');

/**
 * JS Grepper — VS Code client for the analysis server.
 *
 * The extension used to run its own HTTP listener and own the captured files.
 * Both now belong to the server: Burp streams raw JavaScript to it, it
 * beautifies, stores and analyses, and this extension reads the results back.
 */

/** @type {ServerClient|null} */
let client = null;
/** @type {vscode.StatusBarItem|null} */
let statusBar = null;
/** @type {ScriptsProvider|null} */
let scriptsProvider = null;
/** @type {FindingsProvider|null} */
let findingsProvider = null;

let connected = false;
/** Server-reported totals, refreshed on every push. */
let stats = { scripts: 0, findings: 0, queue: 0 };
/** Active result filters. */
let severityFilter = /** @type {string|undefined} */ (undefined);
let searchQuery = /** @type {string|undefined} */ (undefined);

const SEVERITY_ICON = {
    high:   new vscode.ThemeIcon('error',   new vscode.ThemeColor('charts.red')),
    medium: new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow')),
    info:   new vscode.ThemeIcon('info',    new vscode.ThemeColor('charts.blue'))
};

const CATEGORY_ICON = {
    'secret':          'key',
    'crypto':          'shield',
    'api-route':       'radio-tower',
    'graphql':         'symbol-structure',
    'call':            'call-outgoing',
    'schema':          'symbol-object',
    'client-behavior': 'browser',
    'framework':       'symbol-namespace',
    'path':            'link'
};

// ── activation ────────────────────────────────────────────────────────────────

/** @param {vscode.ExtensionContext} context */
function activate(context) {
    scriptsProvider  = new ScriptsProvider();
    findingsProvider = new FindingsProvider();

    context.subscriptions.push(
        vscode.window.createTreeView('jsGrepper.scripts',  { treeDataProvider: scriptsProvider,  showCollapseAll: true }),
        vscode.window.createTreeView('jsGrepper.findings', { treeDataProvider: findingsProvider, showCollapseAll: true })
    );

    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBar.command = 'jsGrepper.reconnect';
    context.subscriptions.push(statusBar);
    updateStatusBar();
    statusBar.show();

    context.subscriptions.push(
        vscode.commands.registerCommand('jsGrepper.refresh',        refreshAll),
        vscode.commands.registerCommand('jsGrepper.reconnect',      reconnect),
        vscode.commands.registerCommand('jsGrepper.openScript',     openScript),
        vscode.commands.registerCommand('jsGrepper.openFinding',    openFinding),
        vscode.commands.registerCommand('jsGrepper.copyValue',      copyValue),
        vscode.commands.registerCommand('jsGrepper.searchFindings', searchFindings),
        vscode.commands.registerCommand('jsGrepper.filterSeverity', filterSeverity),
        vscode.commands.registerCommand('jsGrepper.clearFilters',   clearFilters),
        vscode.commands.registerCommand('jsGrepper.openWorkspace',  openWorkspaceFolder)
    );

    // Reconnect when the user points the extension at a different server.
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('jsGrepper.serverUrl')) reconnect();
        })
    );

    client = new ServerClient(getServerUrl);
    client.on('connected', () => {
        connected = true;
        updateStatusBar();
        refreshAll();
        void mountWorkspace();
    });
    client.on('disconnected', () => {
        connected = false;
        updateStatusBar();
    });
    // A new script means the scripts tree changed; findings follow when analysis lands.
    client.on('script',   () => scriptsProvider && scriptsProvider.refresh());
    client.on('analyzed', () => refreshAll());
    client.connect();

    context.subscriptions.push({ dispose: () => client && client.close() });
}

function deactivate() {
    if (client) client.close();
}

// ── commands ──────────────────────────────────────────────────────────────────

function refreshAll() {
    if (scriptsProvider) scriptsProvider.refresh();
    if (findingsProvider) findingsProvider.refresh();
    void refreshStats();
}

async function refreshStats() {
    if (!client) return;
    try {
        stats = await client.get('/api/v1/stats');
    } catch (e) {
        // Leave the last known totals in place; the status bar shows the
        // connection state separately.
    }
    updateStatusBar();
}

function reconnect() {
    if (!client) return;
    client.reconnect();
    vscode.window.setStatusBarMessage('JS Grepper: reconnecting…', 2000);
}

/** @param {string} diskPath */
function openScript(diskPath) {
    if (!diskPath) return;
    vscode.workspace.openTextDocument(vscode.Uri.file(diskPath))
        .then(doc => vscode.window.showTextDocument(doc, { preview: true }))
        .then(undefined, err => vscode.window.showErrorMessage(`JS Grepper: cannot open — ${err.message}`));
}

/**
 * Opens the analysed source and puts the cursor on the exact finding.
 * @param {any} finding
 */
async function openFinding(finding) {
    if (!finding || !finding.disk_path) return;
    try {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(finding.disk_path));
        const editor = await vscode.window.showTextDocument(doc, { preview: true });

        // Server coordinates are 1-based lines with 0-based columns; VS Code is
        // 0-based on both. Clamp so a stale finding cannot throw.
        const line    = Math.min(Math.max(finding.line - 1, 0), doc.lineCount - 1);
        const endLine = Math.min(Math.max(finding.end_line - 1, line), doc.lineCount - 1);
        const start   = new vscode.Position(line, Math.max(finding.col, 0));
        const end     = new vscode.Position(endLine, Math.max(finding.end_col, 0));
        const range   = new vscode.Range(start, end);

        editor.selection = new vscode.Selection(start, end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } catch (err) {
        vscode.window.showErrorMessage(`JS Grepper: cannot open finding — ${err.message}`);
    }
}

/** @param {any} item */
function copyValue(item) {
    const value = item && (item.finding ? item.finding.value : item.value);
    if (!value) return;
    vscode.env.clipboard.writeText(String(value));
    vscode.window.setStatusBarMessage('JS Grepper: value copied', 2000);
}

async function searchFindings() {
    const value = await vscode.window.showInputBox({
        prompt: 'Search findings',
        placeHolder: 'e.g. api/v2, authToken, graphql',
        value: searchQuery
    });
    if (value === undefined) return;
    searchQuery = value.trim() || undefined;
    if (findingsProvider) findingsProvider.refresh();
}

async function filterSeverity() {
    const pick = await vscode.window.showQuickPick(
        [
            { label: 'All severities', value: undefined },
            { label: 'High only',      value: 'high' },
            { label: 'Medium only',    value: 'medium' },
            { label: 'Info only',      value: 'info' }
        ],
        { placeHolder: 'Filter findings by severity' }
    );
    if (!pick) return;
    severityFilter = pick.value;
    if (findingsProvider) findingsProvider.refresh();
}

function clearFilters() {
    severityFilter = undefined;
    searchQuery = undefined;
    if (findingsProvider) findingsProvider.refresh();
    vscode.window.setStatusBarMessage('JS Grepper: filters cleared', 2000);
}

async function openWorkspaceFolder() {
    const dir = await getWorkspaceDir();
    if (dir && fs.existsSync(dir)) vscode.env.openExternal(vscode.Uri.file(dir));
    else vscode.window.showInformationMessage('JS Grepper: no captured scripts yet.');
}

// ── trees ─────────────────────────────────────────────────────────────────────

/** Captured scripts, grouped by the page that loaded them. */
class ScriptsProvider {
    constructor() {
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
    }

    refresh() { this._emitter.fire(undefined); }

    /** @param {vscode.TreeItem} element */
    getTreeItem(element) { return element; }

    /** @param {any} element */
    async getChildren(element) {
        if (!client || !connected) return [];

        try {
            if (!element) {
                const { hosts } = await client.get('/api/v1/hosts');
                return hosts.map(h => {
                    const item = new vscode.TreeItem(h.host, vscode.TreeItemCollapsibleState.Expanded);
                    item.description  = `${h.scripts} script${h.scripts === 1 ? '' : 's'}`;
                    item.iconPath     = new vscode.ThemeIcon('globe');
                    item.contextValue = 'host';
                    item.host = h.host;
                    return item;
                });
            }

            if (element.contextValue === 'host') {
                const { scripts } = await client.get('/api/v1/scripts', { host: element.host });
                return scripts.map(s => {
                    const item = new vscode.TreeItem(path.basename(s.disk_path), vscode.TreeItemCollapsibleState.None);
                    item.description = `${Math.max(1, Math.round(s.size / 1024))}KB · ${statusLabel(s.status)}`;
                    item.iconPath    = new vscode.ThemeIcon('file-code');
                    item.resourceUri = vscode.Uri.file(s.disk_path);
                    item.tooltip     = new vscode.MarkdownString(
                        `**${path.basename(s.disk_path)}**\n\n` +
                        `URL: \`${s.url}\`\n\n` +
                        `Served by: \`${s.host}\`\n\n` +
                        `Status: ${statusLabel(s.status)}${s.parse_error ? ` — ${s.parse_error}` : ''}`);
                    item.command = { command: 'jsGrepper.openScript', title: 'Open', arguments: [s.disk_path] };
                    item.contextValue = 'script';
                    return item;
                });
            }
        } catch (e) {
            return [errorItem(e)];
        }

        return [];
    }
}

/** Findings, grouped host → category → type → finding. */
class FindingsProvider {
    constructor() {
        this._emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._emitter.event;
        /** @type {Map<string, any[]>} */
        this._cache = new Map();
    }

    refresh() {
        this._cache.clear();
        this._emitter.fire(undefined);
    }

    /** @param {vscode.TreeItem} element */
    getTreeItem(element) { return element; }

    /**
     * Findings for a host are fetched once and grouped locally — the tree needs
     * counts at every level, and one request beats a round trip per node.
     * @param {string} host
     */
    async _findingsFor(host) {
        if (this._cache.has(host)) return this._cache.get(host);
        const { findings } = await client.get('/api/v1/findings', {
            host, severity: severityFilter, q: searchQuery, limit: 5000
        });
        this._cache.set(host, findings);
        return findings;
    }

    /** @param {any} element */
    async getChildren(element) {
        if (!client || !connected) return [];

        try {
            if (!element) return await this._hosts();
            if (element.contextValue === 'findingHost')     return await this._categories(element.host);
            if (element.contextValue === 'findingCategory') return await this._types(element.host, element.category);
            if (element.contextValue === 'findingType')     return await this._leaves(element.host, element.type);
        } catch (e) {
            return [errorItem(e)];
        }

        return [];
    }

    async _hosts() {
        const { hosts } = await client.get('/api/v1/hosts');
        const items = [];
        for (const h of hosts) {
            const findings = await this._findingsFor(h.host);
            if (findings.length === 0) continue;
            const item = new vscode.TreeItem(h.host, vscode.TreeItemCollapsibleState.Expanded);
            item.description  = `${findings.length} finding${findings.length === 1 ? '' : 's'}`;
            item.iconPath     = new vscode.ThemeIcon('globe');
            item.contextValue = 'findingHost';
            item.host = h.host;
            items.push(item);
        }
        if (items.length === 0) items.push(emptyItem());
        return items;
    }

    /** @param {string} host */
    async _categories(host) {
        const findings = await this._findingsFor(host);
        return groupBy(findings, f => f.category).map(([category, group]) => {
            const item = new vscode.TreeItem(category, vscode.TreeItemCollapsibleState.Collapsed);
            item.description  = String(group.length);
            item.iconPath     = new vscode.ThemeIcon(CATEGORY_ICON[category] || 'symbol-misc');
            item.contextValue = 'findingCategory';
            item.host = host;
            item.category = category;
            return item;
        });
    }

    /** @param {string} host @param {string} category */
    async _types(host, category) {
        const findings = (await this._findingsFor(host)).filter(f => f.category === category);
        return groupBy(findings, f => f.type).map(([type, group]) => {
            const item = new vscode.TreeItem(type, vscode.TreeItemCollapsibleState.Collapsed);
            item.description  = String(group.length);
            item.iconPath     = SEVERITY_ICON[group[0].severity] || SEVERITY_ICON.info;
            item.contextValue = 'findingType';
            item.host = host;
            item.type = type;
            return item;
        });
    }

    /** @param {string} host @param {string} type */
    async _leaves(host, type) {
        const findings = (await this._findingsFor(host)).filter(f => f.type === type);
        return findings.map(f => {
            const item = new vscode.TreeItem(f.value, vscode.TreeItemCollapsibleState.None);
            item.description  = `${path.basename(f.disk_path)}:${f.line}`;
            item.iconPath     = SEVERITY_ICON[f.severity] || SEVERITY_ICON.info;
            item.contextValue = 'finding';
            item.finding      = f;
            item.tooltip      = new vscode.MarkdownString(
                `**${f.type}** · ${f.severity}\n\n` +
                '```\n' + String(f.value).slice(0, 500) + '\n```\n\n' +
                (f.snippet ? '`' + String(f.snippet).slice(0, 300) + '`\n\n' : '') +
                `${f.disk_path}:${f.line}:${f.col + 1}`);
            item.command = { command: 'jsGrepper.openFinding', title: 'Go to finding', arguments: [f] };
            return item;
        });
    }
}

// ── helpers ───────────────────────────────────────────────────────────────────

/**
 * Groups while preserving the server's ordering, which is already sorted by
 * severity — so the most serious group surfaces first.
 * @template T
 * @param {T[]} items
 * @param {(item: T) => string} keyOf
 * @returns {[string, T[]][]}
 */
function groupBy(items, keyOf) {
    /** @type {Map<string, T[]>} */
    const map = new Map();
    for (const item of items) {
        const key = keyOf(item);
        const bucket = map.get(key);
        if (bucket) bucket.push(item);
        else map.set(key, [item]);
    }
    return [...map.entries()];
}

/** @param {Error} err */
function errorItem(err) {
    const item = new vscode.TreeItem(`Cannot reach server — ${err.message}`, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon('warning');
    item.command  = { command: 'jsGrepper.reconnect', title: 'Reconnect' };
    return item;
}

function emptyItem() {
    const active = severityFilter || searchQuery;
    const item = new vscode.TreeItem(
        active ? 'No findings match the current filter' : 'No findings yet — browse a site through Burp',
        vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon('search');
    if (active) item.command = { command: 'jsGrepper.clearFilters', title: 'Clear filters' };
    return item;
}

/** @param {string} status */
function statusLabel(status) {
    if (status === 'done')      return 'analysed';
    if (status === 'degraded')  return 'analysed (unparsed)';
    if (status === 'analyzing') return 'analysing…';
    if (status === 'pending')   return 'queued';
    return status;
}

function getServerUrl() {
    const cfg = vscode.workspace.getConfiguration('jsGrepper');
    return cfg.get('serverUrl', 'http://127.0.0.1:7788');
}

/** The server owns the corpus, so ask it where the files are. */
async function getWorkspaceDir() {
    const configured = vscode.workspace.getConfiguration('jsGrepper').get('workspaceDir', '');
    if (configured) return expandHome(String(configured));
    if (!client) return null;
    try {
        const s = await client.get('/api/v1/stats');
        return s.workspace || null;
    } catch (e) {
        return null;
    }
}

/**
 * Adds the server's capture directory to the workspace so plain search and any
 * AI extensions can read the corpus — the reason this extension mounts a folder
 * at all rather than only showing a tree.
 */
async function mountWorkspace() {
    if (!vscode.workspace.getConfiguration('jsGrepper').get('mountWorkspaceFolder', true)) return;

    const dir = await getWorkspaceDir();
    if (!dir || !fs.existsSync(dir)) return;

    const folders = vscode.workspace.workspaceFolders || [];
    if (folders.some(f => f.uri.fsPath === dir)) return;

    vscode.workspace.updateWorkspaceFolders(folders.length, 0, {
        uri: vscode.Uri.file(dir),
        name: 'JS Grepper'
    });
}

/** @param {string} p */
function expandHome(p) {
    return p.replace(/^~($|\/|\\)/, os.homedir() + '$1');
}

function updateStatusBar() {
    if (!statusBar) return;
    if (connected) {
        const queue = stats.queue > 0 ? ` · ${stats.queue} queued` : '';
        statusBar.text = `$(circle-filled) JS Grepper ${stats.findings}`;
        statusBar.tooltip = `Connected to ${getServerUrl()}\n`
            + `${stats.scripts} script(s), ${stats.findings} finding(s)${queue}\n`
            + 'Click to reconnect';
        statusBar.backgroundColor = undefined;
    } else {
        statusBar.text = '$(circle-outline) JS Grepper offline';
        statusBar.tooltip = `Cannot reach ${getServerUrl()}\nIs jsgrepper-server running? Click to retry.`;
        statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    }
}

module.exports = { activate, deactivate };

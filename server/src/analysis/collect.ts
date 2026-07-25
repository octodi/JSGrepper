import * as BabelTraverse from '@babel/traverse';
import type { NodePath, Scope, TraverseOptions } from '@babel/traverse';
import * as t from '@babel/types';
import type { File } from '@babel/types';
import { resolveString } from './strings.js';
import type { Loc } from './types.js';

type TraverseFn = (parent: t.Node, opts: TraverseOptions) => void;

/**
 * @babel/traverse is CommonJS. Depending on how the consumer is bundled the
 * callable turns up bare, on `.default`, or on `.default.default` — take
 * whichever is actually a function rather than betting on one.
 */
const traverse: TraverseFn = (() => {
    const mod = BabelTraverse as unknown as
        { default?: { default?: unknown } | unknown };
    const candidates = [
        (mod.default as { default?: unknown } | undefined)?.default,
        mod.default,
        mod
    ];
    const fn = candidates.find(c => typeof c === 'function');
    if (!fn) throw new Error('@babel/traverse did not resolve to a callable');
    return fn as TraverseFn;
})();

/** Strings below this length carry no signal and would swamp the buckets. */
const MIN_STRING_LENGTH = 4;
const MAX_STRING_LENGTH = 20_000;

export interface StringHit extends Loc {
    value: string;
    /** Built from more than one literal (concatenation, template, join…). */
    composed: boolean;
    /**
     * A template literal we could not fully resolve, rendered with `${name}`
     * placeholders left in place. Route extraction still benefits; secret
     * extraction must ignore these.
     */
    partial: boolean;
}

export interface CallHit extends Loc {
    /** Dotted callee text, e.g. `axios.get`, `$.ajax`, `window.fetch`. */
    callee: string;
    /** Statically resolvable arguments, positionally; null where dynamic. */
    args: (string | null)[];
    /**
     * Static keys of the first object-literal argument. `fetch(url, {method:"POST"})`
     * carries the verb here, not in `args`.
     */
    options: Map<string, string | null> | null;
    node: t.CallExpression;
    scope: Scope;
}

export interface MemberHit extends Loc {
    /** Dotted access text, e.g. `localStorage.setItem`, `document.cookie`. */
    text: string;
}

export interface ObjectHit extends Loc {
    /** Static keys mapped to statically resolvable values (null when dynamic). */
    props: Map<string, string | null>;
    /**
     * The name this object literal is bound to — the property key, variable name
     * or assignment target. Tells `{Authorization: "…"}` nested under `headers`
     * apart from an ordinary config object that happens to have an `apiKey` field.
     */
    contextKey: string | null;
}

/** A string bound to a name — `apiKey: "…"`, `const token = "…"`, `x.secret = "…"`. */
export interface NamedHit extends Loc {
    name: string;
    value: string;
}

/**
 * An assignment to a security-relevant property, recorded whether or not the
 * value is static. `location.href = userControlled` is precisely the case that
 * matters, and it has no resolvable string at all.
 */
export interface AssignHit extends Loc {
    /** Dotted assignment target, e.g. `window.parent.location.href`. */
    target: string;
    /** Resolved value, when it is a static string. */
    value: string | null;
    /** Dotted source expression, e.g. `e.data.loginUri`, when the value is a reference. */
    valueText: string | null;
}

/**
 * One entry in a message dispatch table — `{ OPEN_DBUY: { onMessage: fn }, … }`.
 *
 * Bundled apps rarely call addEventListener directly; they register a routing
 * table with a framework helper. The table is the message protocol, and its
 * keys and destructured parameters describe it completely.
 */
export interface MessageRouteHit extends Loc {
    /** The message type key, e.g. `OPEN_EXTERNAL_SCRIPT`. */
    type: string;
    /** Payload fields the handler accepts. */
    fields: string[];
}

/** A sink assignment inside a message handler, fed from the event object. */
export interface TaintedSink extends Loc {
    target: string;
    valueText: string;
}

/**
 * A `message` event handler and what it does with the payload.
 *
 * The registration alone says little. What a tester needs is the protocol the
 * window accepts and whether the sender is ever validated — a handler that
 * never reads `event.origin` will act on a message from any page that can get
 * a reference to it.
 */
export interface MessageHandlerHit extends Loc {
    /** How it was registered: `addEventListener` or an `onmessage`-style property. */
    kind: 'addEventListener' | 'property';
    registration: string;
    /** Name of the event parameter, when it is a plain identifier. */
    param: string | null;
    /** Fields read off `event.data` — the accepted message protocol. */
    dataFields: string[];
    /** Whether the handler reads `event.origin` or `event.source` at all. */
    validatesSender: boolean;
    /**
     * False when the handler body could not be located (e.g. a reference we
     * could not resolve). Callers must not draw conclusions from
     * `validatesSender` unless this is true — absence of evidence is not
     * evidence of a missing origin check.
     */
    analyzed: boolean;
    taintedSinks: TaintedSink[];
}

export interface Collected {
    source: string;
    lines: string[];
    strings: StringHit[];
    calls: CallHit[];
    members: MemberHit[];
    objects: ObjectHit[];
    named: NamedHit[];
    assignments: AssignHit[];
    messageHandlers: MessageHandlerHit[];
    messageRoutes: MessageRouteHit[];
}

/** Property names under which a dispatch table hangs its handler function. */
const HANDLER_KEYS = new Set(['onMessage', 'onmessage', 'handler', 'handle', 'onMsg', 'callback']);

/** SCREAMING_SNAKE keys — how message types are spelled in practice. */
const MESSAGE_TYPE_KEY = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/**
 * Assignment targets worth recording regardless of what is assigned. Keeping
 * this list narrow is what stops the bucket from filling with every `x.y = z`
 * in a multi-megabyte bundle.
 */
const WATCHED_ASSIGN_TARGETS = new Set([
    'href', 'src', 'srcdoc', 'action', 'location',
    'innerHTML', 'outerHTML', 'cookie', 'domain',
    'onmessage', 'onPostMessage'
]);

/**
 * One traversal, many buckets.
 *
 * Every extractor reads from these buckets rather than walking the AST itself.
 * On a multi-megabyte bundle the difference between one pass and one pass per
 * extractor is the difference between usable and unusable.
 */
export function collect(ast: File, source: string): Collected {
    const out: Collected = {
        source,
        lines: source.split('\n'),
        strings: [],
        calls: [],
        members: [],
        objects: [],
        named: [],
        assignments: [],
        messageHandlers: [],
        messageRoutes: []
    };

    const pushString = (value: string, node: t.Node, composed: boolean, partial = false) => {
        if (value.length < MIN_STRING_LENGTH || value.length > MAX_STRING_LENGTH) return;
        const loc = locOf(node);
        if (!loc) return;
        out.strings.push({ value, composed, partial, ...loc });
    };

    traverse(ast, {
        StringLiteral(path) {
            pushString(path.node.value, path.node, false);
        },

        TemplateLiteral(path) {
            const resolved = resolveString(path.node, path.scope);
            if (resolved) {
                pushString(resolved.value, path.node, true);
                path.skip();
                return;
            }
            // Keep the static skeleton — `${base}/api/v2/users` still names a route.
            const sketch = templateSketch(path.node);
            if (sketch) pushString(sketch, path.node, true, true);
        },

        BinaryExpression(path) {
            if (path.node.operator !== '+') return;
            const resolved = resolveString(path.node, path.scope);
            if (!resolved) return;
            pushString(resolved.value, path.node, true);
            // Everything inside is literal string-building by definition.
            path.skip();
        },

        CallExpression(path) {
            // `.concat()`, `[].join()`, `atob()`, `String.fromCharCode()` — when these
            // resolve, the call is string plumbing and its interior is not interesting.
            const resolved = resolveString(path.node, path.scope);
            if (resolved) {
                pushString(resolved.value, path.node, true);
                path.skip();
                return;
            }

            const callee = memberText(path.node.callee);
            if (!callee) return;
            const loc = locOf(path.node);
            if (!loc) return;

            const args = path.node.arguments.map(arg => {
                if (t.isSpreadElement(arg) || t.isArgumentPlaceholder(arg)) return null;
                return resolveString(arg as t.Node, path.scope)?.value ?? null;
            });

            out.calls.push({
                callee, args, options: firstObjectArg(path.node.arguments, path.scope),
                node: path.node, scope: path.scope, ...loc
            });

            if (callee.split('.').at(-1) === 'addEventListener' && args[0] === 'message') {
                collectMessageHandler(path.get('arguments.1') as NodePath, 'addEventListener', callee, out, loc);
            }
        },

        NewExpression(path) {
            // `new WebSocket(url)`, `new XMLHttpRequest()`, `new EventSource(url)` are
            // sinks in exactly the same sense as fetch(); keep them in one bucket.
            const callee = memberText(path.node.callee);
            const loc = locOf(path.node);
            if (!callee || !loc) return;
            const args = path.node.arguments.map(arg => {
                if (t.isSpreadElement(arg) || t.isArgumentPlaceholder(arg)) return null;
                return resolveString(arg as t.Node, path.scope)?.value ?? null;
            });
            out.calls.push({
                callee: `new ${callee}`, args,
                options: firstObjectArg(path.node.arguments, path.scope),
                node: path.node as unknown as t.CallExpression,
                scope: path.scope, ...loc
            });
        },

        MemberExpression(path) {
            const text = memberText(path.node);
            if (!text) return;
            const loc = locOf(path.node);
            if (loc) out.members.push({ text, ...loc });
        },

        ObjectExpression(path) {
            const loc = locOf(path.node);
            if (!loc) return;
            const props = new Map<string, string | null>();
            for (const prop of path.node.properties) {
                if (!t.isObjectProperty(prop)) continue;
                const key = propertyKey(prop);
                if (key === null) continue;
                const value = t.isExpression(prop.value)
                    ? resolveString(prop.value, path.scope)?.value ?? null
                    : null;
                props.set(key, value);
                if (value !== null) pushNamed(out, key, value, prop);
            }
            if (props.size > 0) out.objects.push({ props, contextKey: bindingName(path), ...loc });

            collectMessageRoutes(path.node, out);
        },

        VariableDeclarator(path) {
            const { id, init } = path.node;
            if (!t.isIdentifier(id) || !init) return;
            const value = resolveString(init, path.scope)?.value;
            if (value !== undefined) pushNamed(out, id.name, value, path.node);
        },

        AssignmentExpression(path) {
            if (path.node.operator !== '=') return;
            const target = t.isLVal(path.node.left) ? memberText(path.node.left) : null;
            if (!target) return;

            const value = resolveString(path.node.right, path.scope)?.value ?? null;
            if (value !== null) pushNamed(out, target, value, path.node);

            const leaf = target.split('.').at(-1) ?? '';
            if (!WATCHED_ASSIGN_TARGETS.has(leaf)) return;

            // `window.onmessage = fn` / `n.onPostMessage = fn` register a handler
            // just as much as addEventListener does, and were previously invisible.
            const loc = locOf(path.node);

            if (leaf === 'onmessage' || leaf === 'onPostMessage') {
                if (loc) collectMessageHandler(path.get('right'), 'property', target, out, loc);
                return;
            }

            if (loc) {
                out.assignments.push({
                    target, value,
                    valueText: memberText(path.node.right),
                    ...loc
                });
            }
        }
    });

    return out;
}

/**
 * Recognises a message dispatch table and extracts the protocol it implements.
 *
 * Two conditions are required: SCREAMING_SNAKE keys, and a value object with a
 * recognised handler property. The handler property is what does the real work
 * — a Redux reducer map (`{ SET_USER: (s, a) => s, … }`) is otherwise
 * indistinguishable from a bare message router, and reducer maps are far more
 * common. Routers that hang functions directly off the type key are therefore
 * not reported: telling them apart would be guessing, and a wrong guess here
 * costs more than the miss.
 */
function collectMessageRoutes(obj: t.ObjectExpression, out: Collected): void {
    const routes: MessageRouteHit[] = [];

    for (const prop of obj.properties) {
        if (!t.isObjectProperty(prop)) continue;
        const key = propertyKey(prop);
        if (!key || key.length < 3 || !MESSAGE_TYPE_KEY.test(key)) continue;
        if (!t.isObjectExpression(prop.value)) continue;

        let fn: t.Function | null = null;
        for (const inner of prop.value.properties) {
            if (!t.isObjectProperty(inner)) continue;
            const innerKey = propertyKey(inner);
            if (!innerKey || !HANDLER_KEYS.has(innerKey)) continue;
            fn = unwrapFunction(inner.value);
            if (fn) break;
        }

        if (!fn) continue;
        const loc = locOf(prop);
        if (loc) routes.push({ type: key, fields: handlerFields(fn), ...loc });
    }

    if (routes.length >= 2) out.messageRoutes.push(...routes);
}

/** Handlers are routinely wrapped — `onMessage: withLogging(function (…) {…})`. */
function unwrapFunction(node: t.Node): t.Function | null {
    if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) return node;
    if (t.isCallExpression(node)) {
        for (const arg of node.arguments) {
            if (t.isFunctionExpression(arg) || t.isArrowFunctionExpression(arg)) return arg;
        }
    }
    return null;
}

/** The payload fields a handler accepts, whether destructured or read off a parameter. */
function handlerFields(fn: t.Function): string[] {
    const first = fn.params[0];
    if (!first) return [];

    // `function ({ scriptInfo: e, scriptUrl: t })` — the pattern names the protocol.
    if (t.isObjectPattern(first)) {
        const fields: string[] = [];
        for (const p of first.properties) {
            if (!t.isObjectProperty(p)) continue;
            const key = !p.computed && t.isIdentifier(p.key) ? p.key.name
                : t.isStringLiteral(p.key) ? p.key.value : null;
            if (key) fields.push(key);
        }
        return fields;
    }

    // `function (t) { … t.updatedData … }` — recover the fields from the reads.
    if (t.isIdentifier(first) && fn.body) {
        const fields = new Set<string>();
        scanPropertyReads(fn.body, first.name, fields, 0);
        return [...fields];
    }

    return [];
}

/**
 * Collects `param.<field>` reads. Hand-rolled rather than using @babel/traverse
 * because it runs on a bare node with no path or scope available.
 */
function scanPropertyReads(node: t.Node, param: string, out: Set<string>, depth: number): void {
    if (depth > 100 || out.size > 40) return;

    // A nested function re-declaring the name shadows ours; its reads are not ours.
    if (depth > 0 && t.isFunction(node)
        && node.params.some(p => t.isIdentifier(p) && p.name === param)) return;

    if (t.isMemberExpression(node) && !node.computed
        && t.isIdentifier(node.object, { name: param }) && t.isIdentifier(node.property)) {
        out.add(node.property.name);
    }

    for (const key of t.VISITOR_KEYS[node.type] ?? []) {
        const child = (node as unknown as Record<string, unknown>)[key];
        if (Array.isArray(child)) {
            for (const c of child) {
                if (isNode(c)) scanPropertyReads(c, param, out, depth + 1);
            }
        } else if (isNode(child)) {
            scanPropertyReads(child, param, out, depth + 1);
        }
    }
}

function isNode(value: unknown): value is t.Node {
    return typeof value === 'object' && value !== null
        && typeof (value as { type?: unknown }).type === 'string';
}

/**
 * Inspects a `message` handler: what it reads off the payload, whether it ever
 * validates the sender, and which sinks it feeds from the event object.
 */
function collectMessageHandler(
    argPath: NodePath | undefined,
    kind: 'addEventListener' | 'property',
    registration: string,
    out: Collected,
    fallbackLoc: Loc
): void {
    if (!argPath || !argPath.node) return;

    const fnPath = resolveFunction(argPath);
    if (!fnPath) {
        // The handler exists but we cannot see its body — report the listener
        // and say nothing about what it validates.
        out.messageHandlers.push({
            kind, registration, param: null, dataFields: [],
            validatesSender: false, analyzed: false, taintedSinks: [],
            ...fallbackLoc
        });
        return;
    }

    const fn = fnPath.node as t.Function;
    const loc = locOf(fn) ?? fallbackLoc;
    const first = fn.params[0];
    const param = t.isIdentifier(first) ? first.name : null;

    const dataFields = new Set<string>();
    const taintedSinks: TaintedSink[] = [];
    let validatesSender = false;

    // `({ data, origin }) => …` destructures the event; the protocol and the
    // origin check are both visible in the parameter itself.
    if (first && t.isObjectPattern(first)) {
        let dataAlias: string | null = null;
        for (const p of first.properties) {
            if (!t.isObjectProperty(p)) continue;
            const key = !p.computed && t.isIdentifier(p.key) ? p.key.name
                : t.isStringLiteral(p.key) ? p.key.value : null;
            if (key === 'origin' || key === 'source') validatesSender = true;
            if (key === 'data' && t.isIdentifier(p.value)) dataAlias = p.value.name;
        }
        if (dataAlias && fn.body) scanPropertyReads(fn.body, dataAlias, dataFields, 0);
    }

    if (param) {
        const dataPrefix = `${param}.data.`;
        const paramPrefix = `${param}.`;

        fnPath.traverse({
            // A nested function that re-declares the same parameter name shadows
            // ours — minified code does this constantly, and attributing its
            // reads to the message payload would be wrong.
            Function(inner) {
                if (inner.node === fn) return;
                const shadows = inner.node.params.some(p => t.isIdentifier(p) && p.name === param);
                if (shadows) inner.skip();
            },

            MemberExpression(mp) {
                const text = memberText(mp.node);
                if (!text) return;
                if (text === `${param}.origin` || text === `${param}.source`) validatesSender = true;
                if (text.startsWith(dataPrefix)) {
                    const field = text.slice(dataPrefix.length).split('.')[0];
                    if (field) dataFields.add(field);
                }
            },

            AssignmentExpression(ap) {
                if (ap.node.operator !== '=') return;
                const target = t.isLVal(ap.node.left) ? memberText(ap.node.left) : null;
                if (!target || !WATCHED_ASSIGN_TARGETS.has(target.split('.').at(-1) ?? '')) return;

                const valueText = memberText(ap.node.right);
                if (!valueText || !valueText.startsWith(paramPrefix)) return;

                const sinkLoc = locOf(ap.node);
                if (sinkLoc) taintedSinks.push({ target, valueText, ...sinkLoc });
            }
        });
    }

    out.messageHandlers.push({
        kind, registration, param,
        dataFields: [...dataFields],
        validatesSender,
        analyzed: true,
        taintedSinks,
        ...loc
    });
}

/**
 * Resolves a handler argument to the function body.
 *
 * `addEventListener("message", onMessage)` is at least as common as an inline
 * function, so follow a plain identifier back to its binding before giving up.
 */
function resolveFunction(path: NodePath): NodePath | null {
    if (path.isFunctionExpression() || path.isArrowFunctionExpression() || path.isFunctionDeclaration()) {
        return path;
    }

    if (path.isIdentifier()) {
        const binding = path.scope.getBinding(path.node.name);
        if (!binding) return null;

        const target = binding.path;
        if (target.isFunctionDeclaration()) return target;
        if (target.isVariableDeclarator()) {
            const init = target.get('init');
            const initPath = Array.isArray(init) ? init[0] : init;
            if (initPath && (initPath.isFunctionExpression() || initPath.isArrowFunctionExpression())) {
                return initPath;
            }
        }
    }

    return null;
}

/** The name an object literal is bound to, looking one level up the tree. */
function bindingName(path: NodePath<t.ObjectExpression>): string | null {
    const parent = path.parent;
    if (t.isObjectProperty(parent) && parent.value === path.node) return propertyKey(parent);
    if (t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) return parent.id.name;
    if (t.isAssignmentExpression(parent) && t.isLVal(parent.left)) return memberText(parent.left);
    return null;
}

/** Static keys of the first object-literal in an argument list. */
function firstObjectArg(
    args: (t.Expression | t.SpreadElement | t.ArgumentPlaceholder)[],
    scope: Scope
): Map<string, string | null> | null {
    for (const arg of args) {
        if (!t.isObjectExpression(arg)) continue;
        const props = new Map<string, string | null>();
        for (const prop of arg.properties) {
            if (!t.isObjectProperty(prop)) continue;
            const key = propertyKey(prop);
            if (key === null) continue;
            props.set(key, t.isExpression(prop.value)
                ? resolveString(prop.value, scope)?.value ?? null
                : null);
        }
        return props;
    }
    return null;
}

function pushNamed(out: Collected, name: string, value: string, node: t.Node): void {
    if (value.length < MIN_STRING_LENGTH || value.length > 4096) return;
    const loc = locOf(node);
    if (loc) out.named.push({ name, value, ...loc });
}

function propertyKey(prop: t.ObjectProperty): string | null {
    if (!prop.computed && t.isIdentifier(prop.key)) return prop.key.name;
    if (t.isStringLiteral(prop.key)) return prop.key.value;
    return null;
}

/** Renders `${a}/x/${b}` keeping simple names visible, matching jswzl's placeholder output. */
function templateSketch(node: t.TemplateLiteral): string | null {
    let out = '';
    let sawStatic = false;
    for (let i = 0; i < node.quasis.length; i++) {
        const chunk = node.quasis[i]!.value.cooked ?? node.quasis[i]!.value.raw;
        if (chunk) sawStatic = true;
        out += chunk;
        const expr = node.expressions[i];
        if (expr) {
            const name = t.isExpression(expr) ? memberText(expr) : null;
            out += '${' + (name ?? '…') + '}';
        }
        if (out.length > MAX_STRING_LENGTH) return null;
    }
    return sawStatic ? out : null;
}

/** Flattens a member chain to dotted text. Returns null if any link is dynamic. */
export function memberText(node: t.Node, depth = 0): string | null {
    if (depth > 12) return null;
    if (t.isIdentifier(node)) return node.name;
    if (t.isThisExpression(node)) return 'this';
    // Render call links in a chain so `angular.module('x').controller` stays matchable.
    if (t.isCallExpression(node) || t.isOptionalCallExpression(node)) {
        const callee = memberText(node.callee, depth + 1);
        return callee === null ? null : `${callee}()`;
    }
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
        const obj = memberText(node.object, depth + 1);
        if (obj === null) return null;
        let prop: string | null = null;
        if (!node.computed && t.isIdentifier(node.property)) prop = node.property.name;
        else if (t.isStringLiteral(node.property)) prop = node.property.value;
        if (prop === null) return null;
        return `${obj}.${prop}`;
    }
    return null;
}

export function locOf(node: t.Node): Loc | null {
    if (!node.loc) return null;
    return {
        line: node.loc.start.line,
        col: node.loc.start.column,
        endLine: node.loc.end.line,
        endCol: node.loc.end.column
    };
}

export type { NodePath };

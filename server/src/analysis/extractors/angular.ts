import type { Finding } from '../types.js';
import { finding, type Extractor, type ExtractorContext } from './base.js';

/**
 * AngularJS registrations. These map the application's internal surface —
 * every service, factory and controller name, which is the vocabulary the rest
 * of the bundle is written in.
 *
 * Matching requires the `angular` root (directly or through a chained
 * `.module()` call), because `.service` and `.component` are far too common
 * as bare method names to key on alone.
 */

const KINDS = new Set([
    'controller', 'service', 'factory', 'directive', 'component',
    'constant', 'value', 'provider', 'filter', 'animation', 'decorator'
]);

export const angular: Extractor = {
    name: 'angular',
    category: 'framework',

    run(ctx: ExtractorContext): Finding[] {
        const out: Finding[] = [];

        for (const call of ctx.c.calls) {
            if (!isAngularChain(call.callee)) continue;

            const kind = call.callee.split('.').at(-1) ?? '';
            const name = call.args[0];

            if (kind === 'module') {
                // `angular.module("app", [...])` declares; `angular.module("app")` retrieves.
                if (name) {
                    out.push(finding('framework.angular.module', 'framework', 'info',
                        `module ${name}`, call, ctx));
                }
                continue;
            }

            if (KINDS.has(kind) && name) {
                out.push(finding(`framework.angular.${kind}`, 'framework', 'info',
                    `${kind} ${name}`, call, ctx));
            }
        }

        // Route registrations reach `$routeProvider` through dependency injection,
        // so they never carry the `angular.` root the checks above rely on. They
        // are identified by their argument shape instead: a path plus a route
        // definition object.
        for (const call of ctx.c.calls) {
            if (call.callee.split('.').at(-1) !== 'when') continue;

            const path = call.args[0];
            if (!path || !path.startsWith('/')) continue;
            if (!call.options || !ROUTE_KEYS.some(k => call.options!.has(k))) continue;

            out.push(finding('framework.angular.when-route', 'framework', 'medium',
                `when ${path}`, call, ctx));
        }

        return out;
    }
};

/** Keys that mark an object as an ngRoute/ui-router route definition. */
const ROUTE_KEYS = ['templateUrl', 'controller', 'template', 'redirectTo', 'resolve', 'controllerAs'];

/**
 * True for `angular.module(…)`, `angular.module().controller(…)` and longer
 * chains, which `memberText` renders with `()` at each call link.
 */
function isAngularChain(callee: string): boolean {
    return callee === 'angular.module'
        || callee.startsWith('angular.')
        || callee.includes('angular.module()');
}

import type { Extractor } from './base.js';
import { secrets } from './secrets.js';
import { crypto } from './crypto.js';
import { paths } from './paths.js';
import { graphql } from './graphql.js';
import { httpCalls } from './http-calls.js';
import { clientApis } from './client-apis.js';
import { sinks } from './sinks.js';
import { angular } from './angular.js';
import { schemas } from './schemas.js';

/**
 * Adding an extractor is one module plus one line here. Order is irrelevant —
 * findings are sorted by severity downstream.
 */
export const EXTRACTORS: Extractor[] = [
    secrets,
    crypto,
    paths,
    graphql,
    httpCalls,
    clientApis,
    sinks,
    angular,
    schemas
];

/** Extractors safe to run without an AST, for the degraded (parse-failed) path. */
export const TEXT_ONLY_EXTRACTORS: Extractor[] = [secrets, crypto];

export type { Extractor, ExtractorContext } from './base.js';
export { makeContext } from './base.js';

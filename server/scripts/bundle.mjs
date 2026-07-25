#!/usr/bin/env node
/**
 * Produces a single self-contained CommonJS file, `build/jsgrepper-server.cjs`.
 *
 * The analysis worker is bundled separately and injected as a string, because a
 * one-file build has no `worker.js` on disk to point `new Worker()` at. This is
 * also what makes the result packageable into an executable — every packager
 * struggles with workers loaded by file path, and none of them care about a
 * worker loaded from a string.
 */
import { build } from 'esbuild';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'build');
mkdirSync(outDir, { recursive: true });

// Node built-ins stay external; everything from npm is inlined.
const shared = {
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    legalComments: 'none',
    logLevel: 'warning'
};

console.log('bundling analysis worker…');
const worker = await build({
    ...shared,
    entryPoints: [path.join(root, 'src/queue/worker.ts')],
    write: false,
    minify: true
});

const workerSource = worker.outputFiles[0].text;
console.log(`  worker: ${(workerSource.length / 1024).toFixed(0)} KB (Babel lives in here)`);

console.log('bundling server…');
const outfile = path.join(outDir, 'jsgrepper-server.cjs');
await build({
    ...shared,
    entryPoints: [path.join(root, 'src/cli.ts')],
    outfile,
    // JSON.stringify gives a correctly escaped JS string literal.
    banner: { js: `globalThis.__JSG_WORKER_SOURCE__ = ${JSON.stringify(workerSource)};` },
    // The banner above always defines the inline worker, so pool.ts never takes
    // its `new URL('./worker.js', import.meta.url)` fallback here. Defining it
    // away keeps `import.meta` out of a CommonJS output, where it is invalid.
    define: { 'import.meta.url': '""' },
    // Keep the server readable in stack traces; the worker is the bulk anyway.
    minify: false
});

const size = statSync(outfile).size;
console.log(`\nbuilt ${path.relative(process.cwd(), outfile)} — ${(size / 1024 / 1024).toFixed(1)} MB`);
console.log('run with:  node build/jsgrepper-server.cjs --help');

// A tiny manifest keeps the packaging step honest about what it is wrapping.
writeFileSync(path.join(outDir, 'bundle.json'), JSON.stringify({
    entry: path.basename(outfile),
    bytes: size,
    workerBytes: workerSource.length,
    builtAt: new Date().toISOString()
}, null, 2) + '\n');

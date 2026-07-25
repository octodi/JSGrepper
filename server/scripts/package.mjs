#!/usr/bin/env node
/**
 * Wraps the bundle from `bundle.mjs` into standalone executables — no Node, no
 * npm, no install step on the target machine.
 *
 * Targets Node 24 because `node:sqlite` is stable there; on 22.x it works but
 * prints an experimental warning users cannot act on.
 *
 * Usage:
 *   node scripts/package.mjs            # every platform
 *   node scripts/package.mjs host       # just this machine's platform
 */
import { exec } from '@yao-pkg/pkg';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'build', 'jsgrepper-server.cjs');
const outPath = path.join(root, 'build', 'bin');

const ALL_TARGETS = [
    { target: 'node24-macos-arm64', name: 'jsgrepper-server-macos-arm64' },
    { target: 'node24-macos-x64',   name: 'jsgrepper-server-macos-x64' },
    { target: 'node24-linux-x64',   name: 'jsgrepper-server-linux-x64' },
    { target: 'node24-linux-arm64', name: 'jsgrepper-server-linux-arm64' },
    { target: 'node24-win-x64',     name: 'jsgrepper-server-win-x64.exe' }
];

function hostTarget() {
    const os = { darwin: 'macos', linux: 'linux', win32: 'win' }[process.platform];
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    return ALL_TARGETS.find(t => t.target.includes(os) && t.target.endsWith(arch))
        ?? ALL_TARGETS[0];
}

if (!existsSync(entry)) {
    process.stderr.write('error: run `npm run bundle` first — build/jsgrepper-server.cjs is missing\n');
    process.exit(1);
}

const targets = process.argv[2] === 'host' ? [hostTarget()] : ALL_TARGETS;
mkdirSync(outPath, { recursive: true });

console.log(`packaging ${targets.length} target(s) from ${path.relative(process.cwd(), entry)}`);
console.log('the first run downloads a base binary per platform (~50 MB each)\n');

for (const { target, name } of targets) {
    process.stdout.write(`  ${target.padEnd(22)} `);
    try {
        await exec([
            entry,
            '--targets', target,
            '--output', path.join(outPath, name),
            '--compress', 'GZip'
        ]);
        const file = path.join(outPath, name);
        if (!name.endsWith('.exe')) chmodSync(file, 0o755);
        console.log(`${(statSync(file).size / 1024 / 1024).toFixed(0)} MB`);
    } catch (err) {
        console.log(`FAILED — ${err.message}`);
    }
}

console.log(`\nbinaries in ${path.relative(process.cwd(), outPath)}:`);
for (const f of readdirSync(outPath).sort()) {
    console.log(`  ${f.padEnd(38)} ${(statSync(path.join(outPath, f)).size / 1024 / 1024).toFixed(0)} MB`);
}
console.log('\nEach is self-contained: no Node, no npm, no install.');

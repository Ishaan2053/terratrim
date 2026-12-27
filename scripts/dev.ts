/** Recompiles on every change and restarts `terratrim serve` when the output changes. */
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tsc = ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'];
const run = { cwd: root, stdio: 'inherit' } as const;

// Once in full first, or the server would start before there is anything to run.
if (spawnSync(process.execPath, tsc, run).status !== 0) process.exit(1);
const children = [
  spawn(process.execPath, [...tsc, '--watch', '--preserveWatchOutput'], run),
  spawn(process.execPath, ['--watch', 'dist/main.js', 'serve'], run),
];
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    for (const child of children) child.kill(signal);
  });
}

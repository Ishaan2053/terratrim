import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { expect, it } from 'vitest';

const src = join(import.meta.dirname, '../src');
/** What each file loads as soon as it is imported. Types vanish, and `import()` waits until it is called. */
const imports = new Map(
  readdirSync(src, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => {
      const code = readFileSync(join(src, file), 'utf8');
      const found = [...code.matchAll(/^(?:import|export)\s(?!type\s)(?:[^;']*?\sfrom\s)?'([^']+)';/gm)];
      const resolve = (to: string) =>
        to.startsWith('.') ? posix.join(posix.dirname(file), to).replace(/\.js$/, '.ts') : to;
      return [file, found.map((match) => resolve(match[1]!))];
    }),
);

function reachable(from: string, seen = new Set<string>()): Set<string> {
  for (const next of imports.get(from) ?? []) {
    if (seen.has(next)) continue;
    seen.add(next);
    reachable(next, seen);
  }
  return seen;
}

it('has no circular imports', () => {
  expect(imports.size).toBeGreaterThan(50);
  for (const files of imports.values()) {
    for (const file of files) if (file.endsWith('.ts')) expect(imports.has(file), file).toBe(true);
  }
  expect([...imports.keys()].filter((file) => reachable(file).has(file))).toEqual([]);
});

it('keeps the algorithms and the vocabulary free of the framework', () => {
  const pure = [...imports.keys()].filter(
    (file) => /^(core|hcl|text)\//.test(file) || /^terraform\/(state|trace|edit|files)\.ts$/.test(file),
  );
  for (const file of [...pure, 'analysis/judge.ts', 'aws/cloud.ts', 'github/forge.ts', 'sim/world.ts']) {
    expect(
      [...reachable(file)].filter((name) => name.startsWith('@nestjs/')),
      file,
    ).toEqual([]);
  }
});

it('loads Nest and the AWS SDK only when they are needed', () => {
  const loads = (file: string, prefix: string) => [...reachable(file)].some((name) => name.startsWith(prefix));
  for (const file of ['main.ts', 'configuration/config.ts']) {
    expect(loads(file, '@nestjs/'), file).toBe(false);
    expect(loads(file, '@aws-sdk/'), file).toBe(false);
  }
  expect(loads('app/app.module.ts', '@nestjs/')).toBe(true);
  expect(loads('app/app.module.ts', '@aws-sdk/')).toBe(false);
});

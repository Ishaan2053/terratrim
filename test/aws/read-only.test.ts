import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import policy from '../../docs/iam-policy.json' with { type: 'json' };

const src = join(import.meta.dirname, '../../src');
const awsImports = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .flatMap((file) => [
    ...readFileSync(join(src, file), 'utf8').matchAll(/import\s+([^;]*?)\s+from\s+'@aws-sdk\/client-([a-z0-9]+)'/g),
  ])
  .map((match) => ({ names: match[1]!, service: match[2]! }));

it('uses only read commands, and the IAM policy grants exactly those', () => {
  const actions = awsImports.flatMap(({ names, service }) =>
    [...names.matchAll(/\b(\w+)Command\b/g)].map((m) => `${service}:${m[1]}`),
  );
  expect(actions.length).toBeGreaterThan(0);
  for (const action of actions) expect(action).toMatch(/:(Get|List|Describe)[A-Z]/);
  expect([...new Set(actions)].sort()).toEqual(policy.Statement.flatMap((s) => s.Action).sort());
});

it('does not import the aggregated clients, whose methods include mutations', () => {
  for (const { names } of awsImports) expect(names).not.toMatch(/\*|\b(CloudWatch|EC2|RDS|S3)\b/);
});

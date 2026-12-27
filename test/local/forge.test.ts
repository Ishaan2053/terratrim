import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LocalForge, readTerraformDir } from '../../src/local/forge.js';
import { planEdits } from '../../src/terraform/trace.js';
import { big, recommend, resource, variable, web } from '../terraform/planning.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'terratrim-local-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (path: string, content: string | Buffer) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
};

it('reads only Terraform files, with POSIX paths, and skips what Terraform downloaded', async () => {
  write('live/main.tf', '\uFEFFa\r\n');
  write('live/prod.auto.tfvars.json', '{}');
  write('modules/api/main.tf', 'b');
  write('live/terraform.tfstate', 'secret');
  write('live/.terraform/modules/x/main.tf', 'no');
  const forge = new LocalForge(dir);
  expect([...(await forge.readFiles(await forge.headCommit()))]).toEqual([
    ['live/main.tf', '\uFEFFa\r\n'],
    ['live/prod.auto.tfvars.json', '{}'],
    ['modules/api/main.tf', 'b'],
  ]);
});

it('keeps a snapshot stable while the directory changes', async () => {
  write('main.tf', 'old');
  const forge = new LocalForge(dir);
  const before = await forge.headCommit();
  write('main.tf', 'new');
  expect(await forge.headCommit()).not.toBe(before);
  expect((await forge.readFiles(before)).get('main.tf')).toBe('old');
});

it('never opens a pull request', async () => {
  await expect(new LocalForge(dir).ensurePullRequest()).rejects.toThrow('read-only');
});

it('explains a directory that is not there', async () => {
  await expect(new LocalForge(join(dir, 'missing')).headCommit()).rejects.toThrow(/Cannot read directory .*ENOENT/);
});

it('carries on without files it cannot read, and says which', async () => {
  write('main.tf', 'a');
  write('vendor/bad.tf', Buffer.from([0x61, 0xff]));
  write('vendor/big.tf.json', ' '.repeat(1024 * 1024 + 1));
  const forge = new LocalForge(dir);
  const files = await forge.readFiles(await forge.headCommit());
  expect([...files]).toEqual([['main.tf', 'a']]);
  expect([...files.unread!]).toEqual([
    ['vendor/bad.tf', { reason: 'not valid UTF-8', text: 'a\uFFFD' }],
    ['vendor/big.tf.json', { reason: 'larger than 1048576 bytes' }],
  ]);
});

/** Windows lets only some accounts make links to files. */
const canLink = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'terratrim-link-'));
  try {
    symlinkSync('x', join(probe, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

it.skipIf(!canLink)('reports symbolic links with the place they lead to', async () => {
  write('shared/c.tfvars', 'x = 1');
  write('prod/main.tf', '');
  const forge = new LocalForge(dir);
  const before = await forge.headCommit();
  symlinkSync('../shared/c.tfvars', join(dir, 'prod/c.auto.tfvars'), 'file');
  symlinkSync('prod', join(dir, 'staging'), 'dir');
  symlinkSync(tmpdir(), join(dir, 'outside'), 'dir');
  symlinkSync('nowhere', join(dir, 'broken.tf'), 'file');

  const after = await forge.headCommit();
  expect(after).not.toBe(before);
  const files = await forge.readFiles(after);
  expect([...files.keys()]).toEqual(['prod/main.tf', 'shared/c.tfvars']);
  expect(Object.fromEntries(files.unread!)).toEqual({
    'prod/c.auto.tfvars': { reason: 'a symbolic link', target: 'shared/c.tfvars' },
    staging: { reason: 'a symbolic link', target: 'prod' },
    outside: { reason: 'a symbolic link', target: null },
    'broken.tf': { reason: 'a symbolic link', target: null },
  });
});

it.skipIf(!canLink)('leads to a refusal instead of an edit that a linked var file would undo', async () => {
  write('shared/c.tfvars', 'size = "m5.xlarge"\n');
  write('prod/main.tf', variable(big) + web('var.size'));
  symlinkSync('../shared/c.tfvars', join(dir, 'prod/c.auto.tfvars'), 'file');
  const files = await readTerraformDir(dir);
  const recommendations = [recommend(resource('aws_instance.web'))];
  const out = planEdits({ files, rootDir: 'prod', varFiles: [], resources: [], recommendations });
  expect(out.plans).toEqual([]);
  expect(out.refusals[0]?.detail).toContain('prod/c.auto.tfvars is a symbolic link');
});

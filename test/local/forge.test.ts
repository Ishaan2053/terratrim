import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LocalForge } from '../../src/local/forge.js';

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

it('explains unreadable input', async () => {
  await expect(new LocalForge(join(dir, 'missing')).headCommit()).rejects.toThrow(/Cannot read directory .*ENOENT/);
  write('bad.tf', Buffer.from([0x61, 0xff]));
  await expect(new LocalForge(dir).headCommit()).rejects.toThrow('bad.tf is not valid UTF-8');
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, expect, it } from 'vitest';
import { FileStateSource, S3StateSource } from '../../src/terraform/state-source.js';

const dir = mkdtempSync(join(tmpdir(), 'terratrim-state-'));
afterAll(() => rmSync(dir, { recursive: true }));
const s3 = mockClient(S3Client);
const client = new S3Client({ region: 'us-east-1' });
const body = (text: string) => ({ Body: { transformToString: async () => text } as never });

function file(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

async function failure(load: Promise<unknown>): Promise<string> {
  // inspect() also shows causes and extra properties, which is what a logger would print.
  return load.then(
    () => 'no error',
    (error: unknown) => inspect(error),
  );
}

it('loads files in order and tolerates a byte order mark', async () => {
  const source = new FileStateSource([file('a.json', '\uFEFF{"version":4}'), file('b.json', '{"version":3}')]);
  expect(await source.load()).toEqual([{ version: 4 }, { version: 3 }]);
});

it('loads s3 objects, keeping slashes in the key', async () => {
  s3.on(GetObjectCommand, { Bucket: 'b', Key: 'env/prod/terraform.tfstate' }).resolves(body('{"version":4}'));
  expect(await new S3StateSource(client, ['s3://b/env/prod/terraform.tfstate']).load()).toEqual([{ version: 4 }]);
});

it('never reveals state content in errors', async () => {
  const secret = 'hunter2 password';
  s3.on(GetObjectCommand, { Key: 'bad' }).resolves(body(secret));
  const fromFile = await failure(new FileStateSource([file('bad.json', secret)]).load());
  const fromS3 = await failure(new S3StateSource(client, ['s3://b/bad']).load());
  for (const text of [fromFile, fromS3]) {
    expect(text).toMatch(/not valid JSON/);
    expect(text).not.toMatch(/hunter2/);
  }
});

it('names the location and the reason when state cannot be read', async () => {
  const denied = Object.assign(new Error('echo hunter2'), { name: 'AccessDenied' });
  s3.on(GetObjectCommand, { Key: 'denied' }).rejects(denied);
  const text = await failure(new S3StateSource(client, ['s3://b/denied']).load());
  expect(text).toMatch(/s3:\/\/b\/denied: AccessDenied/);
  expect(text).not.toMatch(/hunter2/);
  expect(await failure(new FileStateSource([join(dir, 'none')]).load())).toMatch(/none: ENOENT/);
  expect(await failure(new FileStateSource([file('empty', ' ')]).load())).toMatch(/is empty/);
});

it.each(['b/key', 's3://b', 's3://b/', 's3:///key'])('rejects location %s up front', (uri) => {
  expect(() => new S3StateSource(client, [uri])).toThrow(/expected s3:\/\/bucket\/key/);
});

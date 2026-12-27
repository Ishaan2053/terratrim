import { readFile } from 'node:fs/promises';
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { StateSource } from '../core/ports.js';

// State holds secrets in plain text, and JSON.parse and SDK errors can quote their input. Errors from this file
// therefore carry only a location and an error code, and never set `cause`.

export class FileStateSource implements StateSource {
  private readonly paths: string[];

  constructor(paths: string[]) {
    this.paths = paths;
  }

  load(): Promise<unknown[]> {
    return Promise.all(
      this.paths.map(async (path) => {
        let text: string;
        try {
          text = await readFile(path, 'utf8');
        } catch (error) {
          throw new Error(`Cannot read Terraform state ${path}: ${codeOf(error)}`);
        }
        return parse(text, path);
      }),
    );
  }
}

export class S3StateSource implements StateSource {
  private readonly client: S3Client;
  private readonly objects: { uri: string; bucket: string; key: string }[];

  constructor(client: S3Client, uris: string[]) {
    this.client = client;
    this.objects = uris.map((uri) => {
      const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
      if (!match) throw new Error(`Invalid state location "${uri}": expected s3://bucket/key`);
      return { uri, bucket: match[1]!, key: match[2]! };
    });
  }

  load(): Promise<unknown[]> {
    return Promise.all(
      this.objects.map(async ({ uri, bucket, key }) => {
        let text: string | undefined;
        try {
          const out = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
          text = await out.Body?.transformToString('utf-8');
        } catch (error) {
          throw new Error(`Cannot read Terraform state ${uri}: ${codeOf(error)}`);
        }
        return parse(text ?? '', uri);
      }),
    );
  }
}

function parse(text: string, from: string): unknown {
  const json = text.replace(/^\uFEFF/, '');
  if (!json.trim()) throw new Error(`Terraform state ${from} is empty`);
  try {
    return JSON.parse(json);
  } catch {
    throw new Error(`Terraform state ${from} is not valid JSON`);
  }
}

function codeOf(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}

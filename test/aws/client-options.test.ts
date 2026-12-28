import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, expect, it, vi } from 'vitest';
import { clientOptions, REQUEST_TIMEOUT_MS } from '../../src/aws/client-options.js';
import { AwsCloud } from '../../src/aws/cloud.js';
import type { ManagedResource } from '../../src/core/types.js';

let server: Server | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  server?.closeAllConnections();
  server?.close();
});

async function connect(listener: RequestListener) {
  const started = createServer(listener);
  server = started;
  await new Promise<void>((done) => started.listen(0, '127.0.0.1', done));
  return {
    ...clientOptions('us-east-1', 200),
    endpoint: `http://127.0.0.1:${(started.address() as AddressInfo).port}`,
    credentials: { accessKeyId: 'fake', secretAccessKey: 'fake' },
    maxAttempts: 1,
  };
}

it('gives up on a server that accepts the request and never answers', async () => {
  const client = new EC2Client(await connect(() => {}));
  await expect(client.send(new DescribeInstancesCommand({}))).rejects.toMatchObject({ name: 'TimeoutError' });
});

it('gives up on an answer that stalls after its headers', async () => {
  const options = await connect((_, response) => {
    response.writeHead(200, { 'content-length': '100' });
    response.write('{');
  });
  const client = new S3Client({ ...options, forcePathStyle: true });
  const read = async () =>
    (await client.send(new GetObjectCommand({ Bucket: 'b', Key: 'k' }))).Body?.transformToString();
  await expect(read()).rejects.toThrow();
});

it('slows down when AWS limits the rate, instead of giving up on some resources', () => {
  expect(new EC2Client(clientOptions('us-east-1')).config.retryMode).toBe('adaptive');
});

it('is what AwsCloud uses', async () => {
  const seen: unknown[] = [];
  vi.spyOn(EC2Client.prototype, 'send').mockImplementation(async function (this: EC2Client) {
    const { requestHandler } = this.config;
    // The handler resolves its settings on first use.
    await requestHandler.handle({} as never).catch(() => {});
    seen.push(Reflect.get(requestHandler, 'config'));
    return {};
  });
  const web = { kind: 'ec2', id: 'i-1', region: 'us-east-1' } as ManagedResource;
  await new AwsCloud({ fallbackRegion: 'us-east-1' }).tags(web);
  expect(seen).toMatchObject([
    { requestTimeout: REQUEST_TIMEOUT_MS, throwOnRequestTimeout: true, socketTimeout: REQUEST_TIMEOUT_MS },
  ]);
});

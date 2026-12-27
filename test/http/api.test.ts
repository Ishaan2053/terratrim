import { request } from 'node:http';
import { type INestApplication, Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOUR_MS } from '../../src/core/time.js';
import type { Change } from '../../src/core/types.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { loadShop, SimWorld } from '../../src/sim/world.js';
import { type HttpAppOptions, IDLE, startHttpApp } from '../support/http-app.js';

const TOKEN = 'correct-horse-battery-staple-0123456789';
const shop = await loadShop();
let store: SqliteChangeStore;
let app: INestApplication | undefined;
let port: number;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = undefined;
});

async function start(options: Partial<HttpAppOptions> = {}) {
  const started = await startHttpApp({ world: new SimWorld(shop), store, jobs: IDLE, ...options });
  ({ app, port } = started);
  return started.get;
}

const change = (id: string, over: Partial<Change> = {}): Change => ({
  id,
  state: 'proposed',
  createdAt: 1,
  updatedAt: 1,
  baseCommit: 'c',
  recommendations: [
    {
      resource: {
        address: `aws_instance.${id}`,
        modulePath: [],
        type: 'aws_instance',
        name: id,
        kind: 'ec2',
        id: 'i-1',
        region: 'us-east-1',
        attributes: { password: 'SECRET' },
      },
      changes: [{ attribute: 'instance_type', from: 'm6i.xlarge', to: 'm6i.large' }],
      monthlySavingUsd: 10,
      evidence: [],
      caveats: [],
      guards: [],
    },
  ],
  plan: { edits: [], trail: [], affected: [id] },
  prNumber: null,
  mergeCommit: null,
  deployedAt: null,
  revertPrNumber: null,
  reason: null,
  ...over,
});

/** `fetch` does not let callers choose the Host header. */
const statusFor = (host: string, path = '/changes', headers: Record<string, string> = {}) =>
  new Promise<number | undefined>((resolve, reject) => {
    request({ port, host: '127.0.0.1', path, headers: { ...headers, host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on('error', reject)
      .end();
  });

it('keeps the cause of a failed evaluation in the log', async () => {
  const get = await start();
  store.saveRefusals(
    [
      { address: 'aws_instance.a', code: 'evaluation-failed', detail: 'AccessDenied for arn:SECRET' },
      { address: 'aws_instance.b', code: 'drift', detail: 'Source and state disagree' },
    ],
    1,
  );
  expect(await (await get('/refusals')).json()).toEqual({
    refusals: [
      { address: 'aws_instance.a', code: 'evaluation-failed', detail: 'Could not be evaluated, see the log' },
      { address: 'aws_instance.b', code: 'drift', detail: 'Source and state disagree' },
    ],
  });
  expect(await (await get('/')).text()).not.toContain('SECRET');
});

describe('GET /changes', () => {
  interface Page {
    changes: { id: string }[];
    nextCursor: string | null;
  }

  it('pages through every change once, and can be filtered', async () => {
    for (const id of ['a', 'b', 'c', 'd', 'e']) store.insert(change(id, id === 'b' ? { state: 'merged' } : {}));
    const get = await start();
    const read = async (query: string) => {
      const pages: string[][] = [];
      let cursor: string | null = null;
      do {
        const page = (await (await get(`/changes?${query}${cursor ? `&cursor=${cursor}` : ''}`)).json()) as Page;
        pages.push(page.changes.map(({ id }) => id));
        cursor = page.nextCursor;
      } while (cursor);
      return pages;
    };
    expect(await read('limit=2')).toEqual([['a', 'b'], ['c', 'd'], ['e']]);
    expect(await read('limit=2&state=proposed')).toEqual([
      ['a', 'c'],
      ['d', 'e'],
    ]);
    expect(await read('')).toEqual([['a', 'b', 'c', 'd', 'e']]);
  });

  it.each([
    ['limit=0', 'limit'],
    ['limit=201', 'limit'],
    ['limit=x', 'limit'],
    ['cursor=nonsense', 'cursor'],
    ['stat=merged', ''],
  ])('rejects %s and says what is wrong', async (query, path) => {
    const get = await start();
    const response = await get(`/changes?${query}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errors: [{ path, message: expect.any(String) }] });
  });
});

describe('errors', () => {
  it('are problem documents, for unknown paths too', async () => {
    const get = await start();
    for (const [path, status, title] of [
      ['/changes/nope?token=SECRET', 404, 'Not Found'],
      ['/nope?token=SECRET', 404, 'Not Found'],
      ['/changes/%zz', 400, 'Bad Request'],
    ] as const) {
      const response = await get(path);
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      expect(await response.json()).toMatchObject({
        type: 'about:blank',
        title,
        status,
        instance: path.split('?')[0],
        requestId: response.headers.get('x-request-id'),
      });
    }
  });

  it('say nothing about what broke inside, and log it under the same id', async () => {
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const get = await start();
    vi.spyOn(store, 'get').mockImplementation(() => {
      throw new Error('SQLITE_CORRUPT in /srv/SECRET.db');
    });
    const response = await get('/changes/a', { headers: { 'x-request-id': 'from-the-proxy' } });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      instance: '/changes/a',
      requestId: 'from-the-proxy',
    });
    expect(log).toHaveBeenCalledWith('Request from-the-proxy failed', expect.stringContaining('SQLITE_CORRUPT'));
  });
});

describe('every answer', () => {
  it('has security headers, also when it is an error or the documentation', async () => {
    const get = await start();
    for (const path of ['/', '/changes', '/healthz', '/nope', '/docs', '/docs/openapi.json']) {
      const { headers } = await get(path);
      expect(headers.get('content-security-policy'), path).toContain("default-src 'none'");
      expect(headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(headers.get('cross-origin-resource-policy'), path).toBe('same-origin');
      expect(headers.get('access-control-allow-origin'), path).toBeNull();
    }
  });

  it('is logged with an id, without the query, and with harmless ids only', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const get = await start();
    const response = await get('/changes?limit=1&cursor=SECRET', { headers: { 'x-request-id': 'a b' } });
    const id = response.headers.get('x-request-id');
    expect(id).toMatch(/^[\da-f-]{36}$/);
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^GET /changes 400 \\d+ms ${id}$`))),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('SECRET');
  });
});

describe('the host name', () => {
  it('has to be an address, localhost or a configured name', async () => {
    await start({ config: { allowedHosts: ['Terratrim.internal'] } });
    for (const host of ['127.0.0.1:3000', '[::1]:3000', 'localhost:3000', 'LOCALHOST', 'terratrim.internal']) {
      expect(await statusFor(host), host).toBe(200);
    }
    for (const host of ['evil.example', 'localhost.evil.example', 'terratrim.internal.evil.example:3000', '%']) {
      expect(await statusFor(host), host).toBe(421);
    }
    expect(await statusFor('evil.example', '/')).toBe(421);
    expect(await statusFor('any-probe', '/healthz')).toBe(200);
  });
});

describe('the API token', () => {
  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
  const basic = (token: string) => ({ headers: { authorization: `Basic ${btoa(`me:${token}`)}` } });

  it('is required everywhere but for health checks', async () => {
    const get = await start({ apiToken: TOKEN });
    for (const path of ['/', '/changes', '/refusals', '/metrics', '/events']) {
      const response = await get(path);
      expect(response.status, path).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('Bearer');
    }
    expect((await get('/changes', bearer(TOKEN))).status).toBe(200);
    expect((await get('/changes', basic(TOKEN))).status).toBe(200);
    for (const wrong of ['', `${TOKEN}x`, TOKEN.slice(1), TOKEN.toUpperCase()]) {
      expect((await get('/changes', bearer(wrong))).status, wrong).toBe(401);
      expect((await get('/changes', basic(wrong))).status, wrong).toBe(401);
    }
    expect((await get('/healthz')).status).toBe(200);
    await vi.waitFor(async () => expect((await get('/readyz')).status).toBe(200));
  });

  it('does not make up for a foreign host name', async () => {
    await start({ apiToken: TOKEN });
    expect(await statusFor('evil.example', '/changes', bearer(TOKEN).headers)).toBe(421);
  });

  it('allows requesting a scan, but not with what a browser attaches by itself', async () => {
    let scans = 0;
    const get = await start({
      apiToken: TOKEN,
      jobs: {
        ...IDLE,
        scan: async () => {
          scans++;
        },
      },
    });
    await vi.waitFor(() => expect(scans).toBe(1));
    expect((await get('/scans', { method: 'POST' })).status).toBe(401);
    expect((await get('/scans', { method: 'POST', ...basic(TOKEN) })).status).toBe(401);
    expect(scans).toBe(1);
    const response = await get('/scans', { method: 'POST', ...bearer(TOKEN) });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: 'requested' });
    await vi.waitFor(() => expect(scans).toBe(2));
  });

  it('does not promise a scan while the process stops', async () => {
    let finish = () => {};
    const running = new Promise<void>((done) => {
      finish = done;
    });
    const get = await start({ apiToken: TOKEN, jobs: { ...IDLE, scan: () => running } });
    const closing = app!.close();
    await vi.waitFor(async () => {
      const response = await get('/scans', { method: 'POST', ...bearer(TOKEN) });
      expect(response.status).toBe(503);
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      expect(await response.json()).toMatchObject({ status: 503, detail: expect.stringContaining('shutting down') });
    });
    finish();
    await closing;
  });

  it('is what enables scans', async () => {
    const get = await start();
    expect((await get('/scans', { method: 'POST' })).status).toBe(404);
  });
});

describe('the documentation', () => {
  interface Document {
    paths: Record<string, unknown>;
    components: { schemas: Record<string, unknown>; securitySchemes?: unknown };
  }
  const read = async (options: Partial<HttpAppOptions> = {}) =>
    (await (await (await start(options))('/docs/openapi.json')).json()) as Document;

  it('describes the routes with schemas that all exist', async () => {
    const document = await read();
    expect(Object.keys(document.paths).sort()).toEqual(
      ['/changes', '/changes/{id}', '/events', '/healthz', '/metrics', '/readyz', '/refusals'].sort(),
    );
    const { schemas } = document.components;
    const text = JSON.stringify(document);
    const used = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map((match) => match[1]!);
    expect(used).toContain('#/components/schemas/ChangePage');
    expect(used).toContain('#/components/schemas/Problem');
    for (const ref of used) expect(Object.keys(schemas).map((name) => `#/components/schemas/${name}`)).toContain(ref);
    expect(document.paths['/changes']).toMatchObject({
      get: { parameters: [{ name: 'state' }, { name: 'limit', schema: { maximum: 200 } }, { name: 'cursor' }] },
    });
    expect(document.components.securitySchemes).toBeUndefined();
  });

  it('includes scans and the token only if there is one, and never the token itself', async () => {
    const document = await read({ apiToken: TOKEN });
    expect(document).toMatchObject({
      security: [{ bearer: [] }],
      paths: { '/scans': { post: { responses: { 202: {} } } }, '/healthz': { get: { security: [] } } },
      components: { securitySchemes: { bearer: { scheme: 'bearer', bearerFormat: 'opaque' } } },
    });
    expect(JSON.stringify(document.components.securitySchemes)).toMatch(/TERRATRIM_API_TOKEN.*Basic/);
    expect(JSON.stringify(document)).not.toContain(TOKEN);
  });

  it('has a page', async () => {
    const get = await start();
    const page = await get('/docs');
    expect(await page.text()).toContain('swagger-ui');
    expect((await get('/docs/swagger-ui-bundle.js')).status).toBe(200);
  });
});

it('is not ready when the settings name a root module that does not exist', async () => {
  const world = new SimWorld(shop);
  const metrics = vi.fn(world.account.cloud.metrics);
  const cloud = { ...world.account.cloud, metrics };
  const started = await startHttpApp({ world, store, cloud, config: { rootDir: 'nope' } });
  const { get } = started;
  app = started.app;
  await vi.waitFor(async () => {
    const response = await get('/readyz');
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('The latest scan failed');
  });
  expect(await (await get('/metrics')).text()).toContain('terratrim_job_runs_total{job="scan",result="failure"} 1\n');
  // Reading them takes the longest, and nothing could be planned with them.
  expect(metrics).not.toHaveBeenCalled();
});

it('is not ready while a job hangs, whatever the last scan said', async () => {
  const world = new SimWorld(shop);
  let finish = () => {};
  const hanging = () =>
    new Promise<void>((done) => {
      finish = done;
    });
  const get = await start({ world, jobs: { ...IDLE, advance: hanging } });
  const ready = async () => (await get('/readyz')).status;
  await vi.waitFor(async () => expect(await ready()).toBe(200));

  world.clock.advance(HOUR_MS);
  const response = await get('/readyz');
  expect(response.status).toBe(503);
  expect(await response.text()).toContain('advance has been running for more than an hour');
  finish();
  await vi.waitFor(async () => expect(await ready()).toBe(200));
});

describe('GET /metrics', () => {
  it('counts changes that failed in runs that carried on with the others', async () => {
    const get = await start({ jobs: { ...IDLE, advance: async () => ({ checked: 3, failed: 2 }) } });
    await vi.waitFor(async () => {
      const text = await (await get('/metrics')).text();
      expect(text).toContain('terratrim_job_runs_total{job="advance",result="success"} 1\n');
      expect(text).toContain('terratrim_job_failed_items_total{job="advance"} 2\n');
    });
  });
});

describe('the status page', () => {
  it('says why it is empty', async () => {
    const get = await start({ config: { dryRun: true } });
    await vi.waitFor(async () => expect(await (await get('/')).text()).toContain('found nothing to judge'));
    store.saveRefusals([{ address: 'aws_instance.b', code: 'drift', detail: 'Source and state disagree' }], 1);
    const html = await (await get('/')).text();
    expect(html).toContain('for the reasons below');
    expect(html).toContain('TERRATRIM_DRY_RUN=false');
  });

  it('puts what needs a person first, and can stop reloading', async () => {
    store.insert(change('fine', { state: 'verified' }));
    store.insert(change('broken', { state: 'regressed' }));
    const get = await start();
    const html = await (await get('/')).text();
    expect(html.indexOf('aws_instance.broken')).toBeGreaterThan(html.indexOf('Needs attention'));
    expect(html.indexOf('aws_instance.broken')).toBeLessThan(html.indexOf('Finished'));
    expect(html).toContain('http-equiv="refresh"');
    expect(await (await get('/?refresh=off')).text()).not.toContain('http-equiv="refresh"');
  });
});

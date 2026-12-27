import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadApiToken,
  loadConfig,
  loadCredentials,
  loadServiceSettings,
  loadWebhook,
  workflowOptions,
} from '../../src/configuration/config.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'terratrim-config-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const file = (content: unknown) =>
  writeFileSync(join(dir, 'terratrim.json'), typeof content === 'string' ? content : JSON.stringify(content));
const load = (env: Record<string, string> = {}) => loadConfig(env, dir);

describe('loadConfig', () => {
  it('has safe defaults', () => {
    expect(load()).toMatchObject({ dryRun: true, host: '127.0.0.1', port: 3000, baseBranch: 'main', repo: null });
  });

  it('lets the environment override the file, and ignores empty variables', () => {
    file({ port: 4000, dryRun: false, varFiles: ['a.tfvars'], repo: 'acme/infra' });
    const config = load({ TERRATRIM_PORT: '5000', TERRATRIM_DRY_RUN: '', TERRATRIM_VAR_FILES: 'b.tfvars, c.tfvars' });
    expect(config).toMatchObject({
      port: 5000,
      dryRun: false,
      varFiles: ['b.tfvars', 'c.tfvars'],
      repo: { owner: 'acme', name: 'infra' },
    });
  });

  it('only leaves the dry run for an exact "false"', () => {
    expect(load({ TERRATRIM_DRY_RUN: 'false' }).dryRun).toBe(false);
    expect(() => load({ TERRATRIM_DRY_RUN: 'no' })).toThrow(/TERRATRIM_DRY_RUN.*true or false/);
    file({ dryRun: 'false' });
    expect(() => load()).toThrow(/dryRun/);
  });

  it('lists every problem at once and says where each comes from', () => {
    file({ maxOpenPrs: 0, prot: 1 });
    const attempt = () => load({ TERRATRIM_PORT: 'abc', TERRATRIM_REPO: 'infra' });
    for (const part of [/TERRATRIM_PORT/, /TERRATRIM_REPO.*owner\/name/, /maxOpenPrs/, /prot/]) {
      expect(attempt).toThrow(part);
    }
  });

  it.each([
    [{ soakHours: 48, watchDeadlineHours: 24 }, /watchDeadlineHours/],
    [{ lookbackDays: 7 }, /lookbackDays/],
    [{ periodSeconds: 60 }, /periodSeconds/],
    [{ state: ['s3://bucket'] }, /state/],
    [{ rootDir: '../elsewhere' }, /rootDir/],
    [{ githubUrl: 'ftp://github.internal' }, /githubUrl/],
    [{ githubUrl: 'nonsense' }, /githubUrl/],
    [{ githubUrl: 'https://github.internal/api/v3?token=x' }, /githubUrl/],
    [{ scanIntervalMinutes: 60 * 24 * 30 }, /scanIntervalMinutes/],
    [{ allowedHosts: ['http://terratrim.internal'] }, /allowedHosts/],
    [{ webhookFormat: 'xml' }, /webhookFormat must be json or slack/],
    [{ webhookStates: ['merged'] }, /webhookStates.* must be one of pr_open, /],
    [{ webhookStates: [] }, /webhookStates/],
    [{ webhookUrl: 'https://hooks.example' }, /unknown setting "webhookUrl"/],
    [{ apiToken: 'x'.repeat(40) }, /unknown setting "apiToken"/],
  ])('rejects %j', (content, message) => {
    file(content);
    expect(() => load()).toThrow(message);
  });

  it('never repeats a value, because it may be a secret in the wrong place', () => {
    file({ port: 'ghp_SECRET', githubToken: 'ghp_SECRET' });
    let message = '';
    try {
      load({ TERRATRIM_REPO: 'ghp_SECRET', TERRATRIM_SOAK_HOURS: 'ghp_SECRET' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('githubToken');
    expect(message).not.toContain('SECRET');
    file('{ "a": SECRET }');
    expect(() => load()).toThrow(/^(?!.*SECRET).*terratrim\.json is not valid JSON/);
  });

  it('refuses credentials in githubUrl, which would end up in the log', () => {
    const attempt = () => load({ TERRATRIM_GITHUB_URL: 'https://me:SECRET@github.internal/api/v3' });
    expect(attempt).toThrow(/^(?!.*SECRET)[\s\S]*TERRATRIM_GITHUB_URL: githubUrl must not contain credentials/);
    expect(load({ TERRATRIM_GITHUB_URL: 'https://github.internal/api/v3' }).githubUrl).toMatch(/v3$/);
  });

  it('fails when a named config file is missing, but not when the default one is', () => {
    expect(() => load({ TERRATRIM_CONFIG: 'other.json' })).toThrow(/other\.json/);
  });

  it('converts units for the workflow', () => {
    expect(workflowOptions(load({ TERRATRIM_SOAK_HOURS: '24' }))).toMatchObject({ soakMs: 86_400_000, dryRun: true });
  });
});

describe('loadServiceSettings', () => {
  it('names everything that is missing at once, credentials included', () => {
    const attempt = () => loadServiceSettings({}, dir);
    for (const part of [/TERRATRIM_REPO/, /TERRATRIM_STATE/, /GITHUB_TOKEN/, /terratrim\.json/]) {
      expect(attempt).toThrow(part);
    }
  });
});

describe('loadCredentials', () => {
  it('accepts a token or a complete GitHub App, and names what is missing', () => {
    expect(loadCredentials({ GITHUB_TOKEN: 't' }, dir)).toEqual({ token: 't' });
    writeFileSync(join(dir, 'key.pem'), 'KEY');
    const app = { GITHUB_APP_ID: '1', GITHUB_APP_INSTALLATION_ID: '2', GITHUB_APP_PRIVATE_KEY_FILE: 'key.pem' };
    expect(loadCredentials(app, dir)).toEqual({ appId: '1', installationId: '2', privateKey: 'KEY' });
    expect(() => loadCredentials({ GITHUB_APP_ID: '1' }, dir)).toThrow(/GITHUB_APP_INSTALLATION_ID/);
    expect(() => loadCredentials({}, dir)).toThrow(/GITHUB_TOKEN/);
  });

  it('restores line breaks in a key passed through one line', () => {
    const env = { GITHUB_APP_ID: '1', GITHUB_APP_INSTALLATION_ID: '2', GITHUB_APP_PRIVATE_KEY: 'a\\nb' };
    expect(loadCredentials(env, dir)).toMatchObject({ privateKey: 'a\nb' });
  });
});

describe('loadApiToken', () => {
  it('is optional, comes from the environment, and has to be long', () => {
    expect(loadApiToken({ TERRATRIM_API_TOKEN: ' ' })).toBeNull();
    expect(loadApiToken({ TERRATRIM_API_TOKEN: 'a'.repeat(32) })).toBe('a'.repeat(32));
    for (const token of ['SECRET', `SECRET with spaces ${'a'.repeat(32)}`]) {
      const attempt = () => loadApiToken({ TERRATRIM_API_TOKEN: token });
      expect(attempt).toThrow(/^(?!.*SECRET).*TERRATRIM_API_TOKEN must have at least 32/);
    }
  });
});

describe('loadWebhook', () => {
  const url = 'https://hooks.example/services/T0/B0/x?key=y';
  const key = Buffer.alloc(24, 1);

  it('is optional, and reads a secret with or without its usual prefix', () => {
    expect(loadWebhook({ TERRATRIM_WEBHOOK_URL: ' ' })).toBeNull();
    expect(loadWebhook({ TERRATRIM_WEBHOOK_URL: url })).toEqual({ url, secret: null });
    for (const secret of [key.toString('base64'), `whsec_${key.toString('base64')}`]) {
      const env = { TERRATRIM_WEBHOOK_URL: url, TERRATRIM_WEBHOOK_SECRET: secret };
      expect(loadWebhook(env)?.secret?.equals(key)).toBe(true);
    }
  });

  it('rejects what cannot work, without repeating it', () => {
    for (const bad of ['SECRET', 'ftp://hooks.example/SECRET', 'https://me:SECRET@hooks.example']) {
      const attempt = () => loadWebhook({ TERRATRIM_WEBHOOK_URL: bad });
      expect(attempt).toThrow(/^(?!.*SECRET).*TERRATRIM_WEBHOOK_URL must be an http or https URL/);
    }
    for (const bad of ['c2hvcnQ=', `not base64! ${'a'.repeat(40)}`]) {
      const attempt = () => loadWebhook({ TERRATRIM_WEBHOOK_URL: url, TERRATRIM_WEBHOOK_SECRET: bad });
      expect(attempt).toThrow(/^(?!.*(c2hv|aaaa)).*TERRATRIM_WEBHOOK_SECRET must be at least 24 bytes/);
    }
    expect(() => loadWebhook({ TERRATRIM_WEBHOOK_SECRET: 'x' })).toThrow(/TERRATRIM_WEBHOOK_URL is not/);
  });
});

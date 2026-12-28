import { describe, expect, it } from 'vitest';
import type { FileSet, UnreadFile } from '../../src/core/types.js';
import { fileSet } from '../../src/terraform/files.js';
import { checkRootModule } from '../../src/terraform/root-module.js';
import { big, codes, resource, run, variable, web } from './planning.js';

const link = (target: string | null): UnreadFile => ({ reason: 'a symbolic link', target });
const large: UnreadFile = { reason: 'larger than 1048576 bytes' };
const unread = (files: Record<string, UnreadFile>): Pick<FileSet, 'unread'> => ({
  unread: new Map(Object.entries(files)),
});
const a = 'module.a.aws_instance.web';
const call = (source: string) => `module "a" {\n  source = "${source}"\n}\n`;

describe('files that were not read', () => {
  it.each(['extra.tf', 'override.tf', 'gen.tf.json', 'main.tofu'])('refuses beside the link %s', (path) => {
    const out = run(web(big), { details: unread({ [path]: link('shared/x.tf') }) });
    expect(codes(out)).toEqual(['untraceable-expression']);
    expect(out.refusals[0]?.detail).toContain(path);
  });

  it('refuses root variables that an unread var file may set, and nothing else', () => {
    const files = {
      'main.tf': `${variable(big)}${web('var.size')}resource "aws_instance" "db" {\n  instance_type = ${big}\n}\n`,
    };
    const change = ['aws_instance.web', 'aws_instance.db'];
    for (const path of ['c.auto.tfvars', 'terraform.tfvars', 'c.auto.tfvars.json']) {
      const out = run(files, { change, details: unread({ [path]: link('shared/c.tfvars') }) });
      expect(
        out.refusals.map((r) => r.address),
        path,
      ).toEqual(['aws_instance.web']);
      expect(out.refusals[0]?.detail).toContain(path);
      expect(out.plans[0]?.plan.affected).toEqual(['aws_instance.db']);
    }
    const configured = run(files, { varFiles: ['x.tfvars'], details: unread({ 'x.tfvars': large }) });
    expect(configured.refusals[0]?.detail).toBe('x.tfvars is larger than 1048576 bytes and is not read');
  });

  it('ignores what the root does not depend on', () => {
    const details = unread({ 'vendor/x.tf': large, 'vendor/y.tfvars': large, 'docs/latest': link('docs/v2') });
    expect(run(web(big), { details }).refusals).toEqual([]);
  });

  it('names the link when a module directory is one', () => {
    const details = unread({ modules: link('shared/modules') });
    const out = run({ 'main.tf': call('./modules/web') }, { change: [a], details });
    expect(codes(out)).toEqual(['untraceable-expression']);
    expect(out.refusals[0]?.detail).toContain('modules is a symbolic link');
  });
});

describe('links to files that we have', () => {
  const versions = { 'shared/versions.tf': 'terraform {}\n' };

  it('reads what a linked file says, like Terraform', () => {
    const details = unread({ 'prod/versions.tf': link('shared/versions.tf') });
    expect(run({ ...versions, 'prod/main.tf': web(big) }, { rootDir: 'prod', details }).refusals).toEqual([]);

    const ghost = `resource "aws_instance" "ghost" {\n  instance_type = local.size\n}\n`;
    const files = {
      'prod/main.tf': `locals {\n  size = ${big}\n}\n${web('local.size')}`,
      'shared/ghost.tf': ghost,
    };
    const shared = unread({ 'prod/ghost.tf': link('shared/ghost.tf') });
    const out = run(files, { rootDir: 'prod', details: shared, others: [resource('aws_instance.ghost')] });
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toContain('aws_instance.ghost');
  });

  it('never edits through a link', () => {
    const files = {
      'prod/main.tf': variable(big) + web('var.size'),
      'shared/c.tfvars': `size = ${big}\n`,
      'shared/web.tf': web(big),
    };
    const vars = run(files, { rootDir: 'prod', details: unread({ 'prod/c.auto.tfvars': link('shared/c.tfvars') }) });
    expect(codes(vars)).toEqual(['shared-source']);
    expect(vars.refusals[0]?.detail).toContain('prod/c.auto.tfvars is a symbolic link');
    const block = run(files, { rootDir: 'dev', details: unread({ 'dev/web.tf': link('shared/web.tf') }) });
    expect(codes(block)).toEqual(['shared-source']);
  });
});

describe('links that lead to the edited file', () => {
  const files = { 'prod/main.tf': web(big) };
  it.each([
    ['staging/main.tf', 'prod/main.tf'],
    ['staging', 'prod'],
    ['live', '.'],
  ])('refuses because of %s -> %s', (path, target) => {
    const out = run(files, { rootDir: 'prod', details: unread({ [path]: link(target) }) });
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toContain(path);
  });

  it('refuses a linked var file and a linked caller, wherever they are', () => {
    const vars = { 'prod/main.tf': variable() + web('var.size'), 'prod/terraform.tfvars': `size = ${big}\n` };
    const linkedVars = unread({ 'staging/terraform.tfvars': link('prod/terraform.tfvars') });
    expect(codes(run(vars, { rootDir: 'prod', details: linkedVars }))).toEqual(['shared-source']);

    const modules = { 'prod/main.tf': call('../m'), 'm/main.tf': web(big) };
    const options = { change: [a], rootDir: 'prod' };
    expect(run(modules, options).plans).toHaveLength(1);
    for (const target of ['prod/main.tf', null]) {
      const details = unread({ 'staging/main.tf': link(target) });
      expect(codes(run(modules, { ...options, details })), String(target)).toEqual(['shared-source']);
    }
    const app = { ...modules, 'prod/main.tf': call('../app').replace('"a"', '"p"'), 'app/main.tf': call('../m') };
    const details = unread({ 'staging/app': link('app') });
    expect(codes(run(app, { change: [`module.p.${a}`], rootDir: 'prod', details }))).toEqual(['shared-source']);
  });

  it('allows links to anything else', () => {
    const modules = { 'prod/main.tf': call('../m'), 'm/main.tf': web(big), 'shared/versions.tf': 'terraform {}\n' };
    const details = unread({ 'staging/versions.tf': link('shared/versions.tf'), 'docs/x': link('prod2') });
    expect(run(modules, { change: [a], rootDir: 'prod', details }).refusals).toEqual([]);
  });
});

it('treats an unreadable file as a possible caller of a module', () => {
  const files = { 'prod/main.tf': call('../m'), 'm/main.tf': web(big) };
  const plan = (file: UnreadFile) =>
    run(files, { change: [a], rootDir: 'prod', details: unread({ 'other/x.tf': file }) });
  const out = plan(large);
  expect(codes(out)).toEqual(['shared-source']);
  expect(out.refusals[0]?.detail).toContain('other/x.tf');
  // With the text there is nothing to guess.
  expect(plan({ reason: 'not valid UTF-8', text: `# \uFFFD\n${call('../n')}` }).refusals).toEqual([]);
  expect(codes(plan({ reason: 'not valid UTF-8', text: `# \uFFFD\n${call('../m')}` }))).toEqual(['shared-source']);
});

describe('a root module that is not there', () => {
  const check = (files: Record<string, string>, rootDir: string, varFiles: string[] = [], details = {}) =>
    checkRootModule({ files: fileSet(Object.entries(files), details), rootDir, varFiles });

  it('is a mistake in the configuration, not a refusal', () => {
    expect(() => check({ 'main.tf': '' }, 'nope')).toThrow(
      'No Terraform files in the root module "nope". Check --root / rootDir',
    );
    expect(() => check({ 'live/x.tfvars': '' }, 'live')).toThrow(/No Terraform files in the root module "live"/);
    expect(() => check({ 'main.tf': '' }, '.', ['nope.tfvars'])).toThrow(/Var file nope\.tfvars was not found/);
    expect(() => check({ 'v2/main.tf': '' }, 'live', [], unread({ live: link('v2') }))).toThrow(
      /live is a symbolic link/,
    );
    expect(() => run({ 'main.tf': web(big) }, { rootDir: 'nope' })).toThrow(
      /No Terraform files in the root module "nope"/,
    );
  });

  it('accepts files that lead to a more precise refusal', () => {
    for (const path of ['main.tofu', 'x.tf.json', 'override.tf']) check({ [path]: '' }, '.');
    check({}, '.', ['x.tfvars'], unread({ 'main.tf': link(null), 'x.tfvars': large }));
    check({ 'live/main.tf': '', 'live/e/x.tfvars': '', 'y.tfvars': '' }, './live/', ['e/x.tfvars', 'y.tfvars']);
  });
});

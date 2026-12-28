import { describe, expect, it } from 'vitest';
import { blockAddress, findConsumers } from '../../src/terraform/find-consumers.js';
import { big, resource, run, variable, web } from './planning.js';

const other = (name: string, value: string) => `resource "aws_instance" "${name}" {\n  instance_type = ${value}\n}\n`;

function search(before: Record<string, string>, after: Record<string, string>, change = ['aws_instance.web']) {
  const { plans } = run(before, { change });
  const base = new Map(Object.entries(before));
  const head = { files: new Map(Object.entries({ ...before, ...after })), rootDir: '.', varFiles: [] };
  return findConsumers(head, base, plans[0]!.plan.edits);
}

describe('resources that use an edited value', () => {
  it('finds one that was added later, wherever the value has moved to', () => {
    const before = { 'main.tf': `locals {\n  size = ${big}\n}\n${web('local.size')}` };
    const after = {
      'main.tf': web('local.size') + other('new', 'local.size'),
      'locals.tf': `# moved\nlocals {\n  size = "m5.large"\n}\n`,
    };
    expect(search(before, after)).toEqual({ addresses: ['aws_instance.new', 'aws_instance.web'], problems: [] });
  });

  it.each([
    ['a default', { 'main.tf': variable(big) + web('var.size') }],
    ['a var file', { 'main.tf': variable() + web('var.size'), 'terraform.tfvars': `size = ${big}\n` }],
  ])('follows %s', (_name, before) => {
    const after = { 'new.tf': other('new', 'var.size') };
    expect(search(before, after).addresses).toEqual(['aws_instance.new', 'aws_instance.web']);
  });

  it('recognises a value inside parentheses or a template', () => {
    const before = { 'main.tf': `locals {\n  size = (${big})\n}\n${web('local.size')}` };
    const after = { 'new.tf': other('new', `"\${local.size}"`) };
    expect(search(before, after)).toEqual({ addresses: ['aws_instance.new', 'aws_instance.web'], problems: [] });
  });

  it('follows module arguments and literals inside a module', () => {
    const a = 'module.a.aws_instance.web';
    const module = variable(undefined) + web('var.size');
    const files = { 'main.tf': `module "a" {\n  source = "./m"\n  size = ${big}\n}\n`, 'm/main.tf': module };
    expect(search(files, { 'm/new.tf': other('new', 'var.size') }, [a]).addresses).toEqual([
      'module.a.aws_instance.new',
      a,
    ]);
    const literal = { 'main.tf': 'module "a" {\n  source = "./m"\n}\n', 'm/main.tf': web(big) };
    const twice = `${literal['main.tf']}module "b" {\n  source = "./m"\n}\n`;
    expect(search(literal, { 'main.tf': twice }, [a]).addresses).toEqual([a, 'module.b.aws_instance.web']);
  });

  it('reports what it cannot follow instead of throwing', () => {
    const before = { 'main.tf': `locals {\n  size = ${big}\n}\n${web('local.size')}` };
    const output = 'output "o" {\n  value = local.size\n}\n';
    expect(search(before, { 'o.tf': output })).toEqual({
      addresses: [],
      problems: [expect.stringContaining('o.tf:2')],
    });
    expect(search(before, { 'main.tf': 'locals {{{' }).problems).toHaveLength(1);
  });
});

it('names a block without instance keys', () => {
  expect(blockAddress(resource('module.m["x"].aws_instance.web[0]'))).toBe('module.m.aws_instance.web');
  const volume = { ...resource('aws_instance.web'), kind: 'ebs' as const };
  expect(blockAddress(volume)).toBe('aws_instance.web.root_block_device');
});

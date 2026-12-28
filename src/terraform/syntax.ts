import { posix } from 'node:path';
import { Refused } from '../core/refused.js';
import type { SourceEdit } from '../core/types.js';
import type { Attribute, Block, Body, Expression, HclFile } from '../hcl/ast.js';

export interface Located<T> {
  file: HclFile;
  node: T;
}

export type Named = 'var' | 'local';

/** What `(x)` and `"${x}"` stand for. */
export function unwrap(value: Expression): Expression {
  let inner = value;
  while (inner.kind === 'wrapped') inner = inner.inner;
  return inner;
}

export function* attributesIn(body: Body, blocks: Block[] = []): Generator<{ attribute: Attribute; blocks: Block[] }> {
  for (const attribute of body.attributes) yield { attribute, blocks };
  for (const block of body.blocks) yield* attributesIn(block.body, [...blocks, block]);
}

export function rejectRepeatedAttributes(file: HclFile, body: Body): void {
  const names = new Set<string>();
  for (const attribute of body.attributes) {
    if (names.has(attribute.name)) {
      throw new Refused('untraceable-expression', `${attribute.name} is set twice, again at ${at(file, attribute)}`);
    }
    names.add(attribute.name);
  }
  for (const block of body.blocks) rejectRepeatedAttributes(file, block.body);
}

export function attributeOf(block: Block, name: string): Attribute | undefined {
  return block.body.attributes.find((attribute) => attribute.name === name);
}

/** What references call a block: `aws_instance.web`, `data.aws_ami.x`, `var.size`. */
export function nameOf({ type, labels }: Block): string {
  const prefix = type === 'resource' ? [] : [type === 'variable' ? 'var' : type];
  return [...prefix, ...labels].join('.');
}

export function cleanDir(dir: string): string {
  return posix.normalize(dir || '.').replace(/(?<=.)\/$/, '');
}

export function at(file: HclFile, node: { range: { start: number } } | { range: SourceEdit }): string {
  return `${file.path}:${lineOf(file, node.range.start)}`;
}

export function lineOf(file: HclFile, offset: number): number {
  return file.text.slice(0, offset).split('\n').length;
}

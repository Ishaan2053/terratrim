import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { type Body, type Expression, HclSyntaxError, parseHcl, type Range } from '../../src/hcl/index.js';

/** One parse result, in the oracle's shape: offsets in UTF-8 bytes. `error` is null when the text was accepted. */
export interface Outcome {
  error: string | null;
  body: unknown;
}

const oracleDir = fileURLToPath(new URL('../../tools/hcl-oracle', import.meta.url));

export function hasGo(): boolean {
  return spawnSync('go', ['version']).status === 0;
}

/** HashiCorp's verdict on every text, from a single Go process. */
export function askOracle(texts: string[]): Outcome[] {
  const run = spawnSync('go', ['run', '.'], {
    cwd: oracleDir,
    input: JSON.stringify(texts),
    encoding: 'utf8',
    maxBuffer: 2 ** 30,
  });
  if (run.status !== 0) throw new Error(`hcl-oracle failed: ${run.error?.message ?? run.stderr}`);
  const results = JSON.parse(run.stdout) as { error?: string; body?: unknown }[];
  return results.map((r) => ({ error: r.error ?? null, body: r.body ?? null }));
}

export function askOurs(text: string): Outcome {
  try {
    const { body } = parseHcl('test.tf', text);
    return { error: null, body: convertBody(body, byteOffsets(text)) };
  } catch (error) {
    if (!(error instanceof HclSyntaxError)) throw error;
    return { error: error.message, body: null };
  }
}

/** UTF-8 byte offset of every UTF-16 offset. */
function byteOffsets(text: string): (range: Range) => Range {
  const bytes = new Uint32Array(text.length + 1);
  let total = 0;
  for (let i = 0; i < text.length; ) {
    const point = text.codePointAt(i)!;
    const units = point > 0xffff ? 2 : 1;
    bytes.fill(total, i, i + units);
    total += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    i += units;
  }
  bytes[text.length] = total;
  return ({ start, end }) => ({ start: bytes[start]!, end: bytes[end]! });
}

type Convert = (range: Range) => Range;

function convertBody(body: Body, at: Convert): unknown {
  return {
    attributes: body.attributes.map((a) => ({
      name: a.name,
      nameRange: at(a.nameRange),
      range: at(a.range),
      value: convertExpression(a.value, at),
    })),
    blocks: body.blocks.map((b) => ({
      type: b.type,
      labels: b.labels,
      range: at(b.range),
      inner: at(b.body.range),
      body: convertBody(b.body, at),
    })),
  };
}

function convertExpression(e: Expression, at: Convert): unknown {
  const out: Record<string, unknown> = {
    kind: e.kind,
    range: at(e.range),
    references: e.references.map((r) => ({
      path: r.path,
      complete: r.complete,
      steps: r.steps.map((step) => (step === null || typeof step === 'string' ? step : convertExpression(step, at))),
      range: at(r.range),
    })),
  };
  if ('value' in e) out['value'] = e.value;
  if (e.kind === 'wrapped') out['inner'] = convertExpression(e.inner, at);
  if (e.kind === 'opaque' && e.call) {
    out['call'] = { name: e.call.name, args: e.call.args.map((arg) => convertExpression(arg, at)) };
  }
  // Go leaves out empty lists.
  if (e.kind === 'object' && e.entries.length > 0) {
    out['entries'] = e.entries.map(({ key, value }) => ({ key, value: convertExpression(value, at) }));
  }
  if (e.kind === 'tuple' && e.items.length > 0) out['items'] = e.items.map((item) => convertExpression(item, at));
  return out;
}

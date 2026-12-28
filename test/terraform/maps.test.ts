// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import { describe, expect, it } from 'vitest';
import { splitTrail } from '../../src/core/values.js';
import { indexSuffix, instanceKeys } from '../../src/terraform/addresses.js';
import { planRevert } from '../../src/terraform/edit.js';
import { big, codes, recommend, resource, run, small, variable, web } from './planning.js';

const locals = (body: string) => `locals {\n${body}\n}\n`;
const forEach = (value: string) => `  for_each = ${value}\n`;
const instance = (name: string, type: string, extra = '') => web(type, extra).replace('"web"', `"${name}"`);
const call = (body: string, name = 'm') => `module "${name}" {\n  source = "./m"\n${body}}\n`;
const at = (key: string) => `aws_instance.web["${key}"]`;
const inModule = (key: string, name = 'm') => `module.${name}["${key}"].aws_instance.web`;
const two = locals(`  sizes = {\n    a = ${big}\n    b = ${big}\n  }`);
const edited = two.replace(big, small);

it('reads instance keys from an address', () => {
  const keys = (address: string, modulePath: string[]) =>
    instanceKeys({ ...resource('aws_instance.x'), address, modulePath });
  expect(keys('aws_instance.web', [])).toEqual([null]);
  expect(keys('module.a["x.y"].module.b[0].module.c.aws_instance.web["$${z}\\"]"]', ['a', 'b', 'c'])).toEqual([
    'x.y',
    null,
    null,
    '${z}"]',
  ]);
  expect(keys('module.module["k"].aws_instance.web["1"].root_block_device[0]', ['module'])).toEqual(['k', '1']);
  expect(keys('aws_instance.web[1].root_block_device[0]', [])).toEqual([null]);
  expect(keys('module.a["\\b"].aws_instance.web', ['a'])).toEqual([undefined, undefined]);
});

it('counts an instance with an address it cannot read as one that may be affected', () => {
  const files = {
    'main.tf': call(`${forEach(`{ p = ${big} }`)}  size = each.value\n`),
    'm/main.tf': variable() + web('var.size', forEach('{ a = 1, "\\u0008" = 1 }')),
  };
  const [a, unreadable] = ['a', '\\b'].map((key) => `${inModule('p')}["${key}"]`) as [string, string];
  expect(codes(run(files, { change: [a], others: [resource(unreadable)] }))).toEqual(['shared-source']);
});

describe('a size in a map', () => {
  it('is edited alone, and the trail says where it is', () => {
    const out = run(two + web('local.sizes.a') + instance('other', 'local.sizes["b"]'), {
      others: [resource('aws_instance.other')],
    });
    expect(out.refusals).toEqual([]);
    expect(out.after[0]?.['main.tf']).toBe(edited + web('local.sizes.a') + instance('other', 'local.sizes["b"]'));
    expect(out.plans[0]?.plan.affected).toEqual(['aws_instance.web']);
    expect(out.plans[0]?.plan.trail.at(-1)).toEqual({ file: 'main.tf', line: 3, description: 'local.sizes["a"]' });
  });

  it('needs everything that reads the same key to agree', () => {
    const source = two + web('local.sizes.a') + instance('other', 'local.sizes["a"]');
    expect(codes(run(source, { others: [resource('aws_instance.other')] }))).toEqual(['shared-source']);
    const both = run(source, { change: ['aws_instance.web', 'aws_instance.other'] });
    expect(both.plans.map(({ plan }) => plan.affected)).toEqual([['aws_instance.other', 'aws_instance.web']]);
  });

  it('is followed through variables, var files and module arguments', () => {
    const files = {
      'main.tf': variable('{}', 'config') + call('  app = var.config.api\n'),
      'terraform.tfvars': `config = { api = { type = "t3.micro" } }\n`,
      'prod.tfvars': `config = {\n  api = { type = ${big}, port = 1 }\n}\n`,
      'm/main.tf': `${variable(undefined, 'app') + web('var.app["type"]')}output "port" {\n  value = var.app.port\n}\n`,
    };
    const change = ['module.m.aws_instance.web'];
    const out = run(files, { change, varFiles: ['prod.tfvars'] });
    expect(out.after).toEqual([{ 'prod.tfvars': files['prod.tfvars'].replace(big, small) }]);
    // Var files replace the whole map, so what an earlier one says about a missing key does not count.
    const without = run({ ...files, 'prod.tfvars': 'config = { db = {} }\n' }, { change, varFiles: ['prod.tfvars'] });
    expect(without.refusals).toMatchObject([
      { code: 'untraceable-expression', detail: 'The map at prod.tfvars:1 has no "api"' },
    ]);
  });

  it.each([
    'output "o" {\n  value = local.sizes\n}\n',
    'output "o" {\n  value = local.sizes.a\n}\n',
    'output "o" {\n  value = [for k in ["a"] : local.sizes[k]]\n}\n',
    'output "o" {\n  value = local.sizes[*].b\n}\n',
    'output "o" {\n  value = values(local.sizes)\n}\n',
    locals('  all = merge(local.sizes, {})'),
    'module "x" {\n  source = "example/remote/aws"\n  sizes = local.sizes\n}\n',
    'resource "aws_instance" "late" {\n  for_each = toset(["a"])\n  instance_type = local.sizes[each.key]\n}\n',
    'resource "aws_sqs_queue" "q" {\n  for_each = local.sizes\n  name = each.value\n}\n',
    'resource "aws_instance" "x" {\n  for_each = { b = 1 }\n  tags = { x = [for each in [{ key = "a" }] : local.sizes[each.key]][0] }\n}\n',
  ])('is refused when it is also used in %s', (extra) => {
    expect(codes(run(two + web('local.sizes.a') + extra))).toEqual(['shared-source']);
  });

  it.each([
    'output "o" {\n  value = "${local.sizes.b}-${local.sizes["b"]}"\n}\n',
    'resource "aws_sqs_queue" "q" {\n  for_each = local.sizes\n  name = each.key\n}\n',
    'resource "aws_sqs_queue" "q" {\n  for_each = { b = 1 }\n  name = local.sizes[each.key]\n}\n',
    locals('  unused = { x = local.sizes.a }'),
  ])('is not held up by %s', (extra) => {
    expect(run(two + web('local.sizes.a') + extra).refusals).toEqual([]);
  });
});

it.each([
  'a = { x = local.a, s = "m5.xlarge" }',
  'a = { x = local.b, s = "m5.xlarge" }\n  b = { y = local.a, z = local.a }',
])('refuses a map that contains itself: %s', (source) => {
  expect(run(locals(`  ${source}`) + web('local.a.s')).refusals).toMatchObject([
    { code: 'untraceable-expression', detail: expect.stringMatching(/^Circular value at main\.tf:[23]$/) },
  ]);
});

describe('a size for each instance', () => {
  it.each([
    ['each.value', forEach('local.sizes')],
    ['local.sizes[each.key]', forEach('local.sizes')],
    ['local.sizes[each.key]', forEach('toset(["a", "b"])')],
  ])('is edited alone when it is %s with%s', (type, repeat) => {
    const out = run(two + web(type, repeat), { change: [at('a')], others: [resource(at('b'))] });
    expect(out.refusals).toEqual([]);
    expect(out.after).toEqual([{ 'main.tf': edited + web(type, repeat) }]);
    expect(out.plans[0]?.plan.affected).toEqual([at('a')]);
  });

  it('can be written in the for_each itself, and be undone after other edits', () => {
    const source = web('each.value.type', forEach(`{\n    a = { type = ${big} }\n    b = { type = ${big} }\n  }`));
    const out = run(source, { change: [at('b')], others: [resource(at('a'))] });
    const after = source.replace(`b = { type = ${big}`, `b = { type = ${small}`);
    expect(out.after).toEqual([{ 'main.tf': after }]);
    const [base, head] = [source, `# later\n${after}`].map((text) => new Map([['main.tf', text]]));
    expect(planRevert(base!, out.plans[0]!.plan.edits, head!)?.get('main.tf')).toBe(`# later\n${source}`);
  });

  it('never edits a key, or a set whose items are the keys', () => {
    for (const [type, set] of [
      ['each.key', `{ ${big} = 1 }`],
      ['each.key', `toset([${big}])`],
      ['each.value', `toset([${big}])`],
      ['each.value', `[${big}]`],
    ] as const) {
      const change = [recommend(resource('aws_instance.web["m5.xlarge"]'))];
      expect(codes(run(web(type, forEach(set)), { change })), `${type} of ${set}`).toEqual(['untraceable-expression']);
    }
    for (const set of ['toset([local.size])', '{ (local.size) = 1 }', 'local.size']) {
      const source = locals(`  size = ${big}`) + web('local.size') + instance('other', '"x"', forEach(set));
      expect(codes(run(source)), set).toEqual(['shared-source']);
    }
  });

  it('does not trust the keys of a variable whose type can add some', () => {
    const typed = (type: string) =>
      `variable "on" {\n  type = object({ ${type} })\n  default = { b = 1 }\n}\n${two}${web('local.sizes.a')}${instance('x', 'local.sizes[each.key]', forEach('var.on'))}`;
    const others = [resource('aws_instance.x["b"]')];
    expect(run(typed('b = number'), { others }).refusals).toEqual([]);
    expect(codes(run(typed('a = optional(number, 1), b = number'), { others }))).toEqual(['shared-source']);
  });

  it('ignores a set of other keys, and does not claim that an instance exists when keys are not known', () => {
    const other = (keys: string) => two + web('local.sizes.a') + instance('o', 'local.sizes[each.key]', forEach(keys));
    expect(run(other('toset(["b"])')).refusals).toEqual([]);
    for (const keys of ['toset(["a"])', 'toset(var.on)', 'toset(["b", var.on])', 'var.on', 'tolist(["b"])']) {
      const { refusals } = run(variable(undefined, 'on') + other(keys), { others: [resource('aws_instance.o["b"]')] });
      expect(refusals, keys).toMatchObject([
        { code: 'shared-source', detail: 'aws_instance.o["a"] would use the same value, but is not in state' },
      ]);
    }
  });

  it.each([
    ['each.value', 'local.sizes'],
    ['local.sizes[each.key]', 'local.sizes'],
    ['each.value', 'toset(["a"])'],
  ])('reports an instance that is only in state as drift, with %s and %s', (type, keys) => {
    const { refusals } = run(two + web(type, forEach(keys)), { change: [at('zz')] });
    expect(refusals).toMatchObject([
      { code: 'drift', detail: '"zz" is in state, but not in the for_each at main.tf:10' },
    ]);
  });

  it('refuses instances that the source no longer has, and those of count', () => {
    expect(codes(run(two + web('local.sizes[each.key]', forEach('{ b = 1 }')), { change: [at('a')] }))).toEqual([
      'drift',
    ]);
    const counted = run(two + web('local.sizes[each.key]', '  count = 1\n'), { change: ['aws_instance.web[0]'] });
    expect(codes(counted)).toEqual(['untraceable-expression']);
  });

  it('refuses to add an attribute to all instances for one of them', () => {
    const disk = (key: string) =>
      recommend(resource(`aws_ebs_volume.d["${key}"]`, { type: 'gp2' }), [
        { attribute: 'type', from: 'gp2', to: 'gp3' },
        { attribute: 'iops', from: null, to: 3000 },
      ]);
    const source = 'resource "aws_ebs_volume" "d" {\n  for_each = { a = "gp2", b = "gp2" }\n  type = each.value\n}\n';
    expect(codes(run(source, { change: [disk('a')], others: [disk('b').resource] }))).toEqual([
      'untraceable-expression',
    ]);
    const inPlace = source.replace('each.value', '"gp2"');
    expect(codes(run(inPlace, { change: [disk('a')], others: [disk('b').resource] }))).toEqual(['shared-source']);
    expect(run(inPlace, { change: [disk('a'), disk('b')] }).plans).toHaveLength(1);
  });
});

describe('a size for each instance of a module', () => {
  const module = { 'm/main.tf': variable() + web('var.size') };

  it.each(['each.value', 'local.sizes[each.key]'])('is edited alone when the argument is %s', (value) => {
    const source = call(`${forEach('local.sizes')}  size = ${value}\n`);
    const out = run(
      { 'main.tf': two + source, ...module },
      { change: [inModule('a')], others: [resource(inModule('b'))] },
    );
    expect(out.refusals).toEqual([]);
    expect(out.after).toEqual([{ 'main.tf': edited + source }]);
  });

  it('keeps the keys of the module and of a resource in it apart', () => {
    const files = {
      'main.tf': `${locals(`  apps = {\n    a = { b = ${big} }\n    b = { a = ${big}, b = ${big} }\n  }`)}${call(`${forEach('local.apps')}  size = each.value\n`)}`,
      'm/main.tf': variable() + web('each.value', forEach('var.size')),
    };
    const [ab, ba, bb] = ['a b', 'b a', 'b b'].map((keys) => {
      const [outer, inner] = keys.split(' ');
      return `module.m["${outer}"].aws_instance.web["${inner}"]`;
    });
    const out = run(files, { change: [ba!], others: [resource(ab!), resource(bb!)] });
    expect(out.after).toEqual([{ 'main.tf': files['main.tf'].replace(`{ a = ${big}`, `{ a = ${small}`) }]);
    expect(out.plans[0]?.plan.affected).toEqual([ba]);
  });

  it('lets two calls that read the same key change only together', () => {
    const calls = call(`${forEach('local.sizes')}  size = each.value\n`) + call('  size = local.sizes.a\n', 'n');
    const n = 'module.n.aws_instance.web';
    const files = { 'main.tf': two + calls, ...module };
    const others = [resource(inModule('b'))];
    expect(codes(run(files, { change: [inModule('a')], others: [...others, resource(n)] }))).toEqual(['shared-source']);
    expect(run(files, { change: [inModule('a'), n], others }).plans[0]?.plan.affected).toEqual(
      [n, inModule('a')].sort(),
    );
  });

  it('refuses the default of a variable that one instance may get by passing null', () => {
    const files = {
      'main.tf': call(`${forEach('{ a = null, b = "c5.large" }')}  size = each.value\n`) + call('', 'n'),
      'm/main.tf': `variable "size" {\n  default = ${big}\n  nullable = false\n}\n${web('var.size')}`,
    };
    const change = ['module.n.aws_instance.web'];
    expect(codes(run(files, { change, others: [resource(inModule('a'))] }))).toEqual(['shared-source']);
  });
});

describe('reading and writing keys', () => {
  const output = (value: string) => `output "o" {\n  value = ${value}\n}\n`;
  const deep = locals(`  m = {\n    a = { a = ${big}, b = ${big} }\n    b = { a = ${big}, b = ${big} }\n  }`);

  it.each([
    [
      'a key written in another Unicode form',
      locals(`  s = { "é" = ${big} }`),
      'local.s["é"]',
      output('local.s.e\u0301'),
    ],
    ['steps after a splat', locals(`  s = { x = { y = ${big} } }`), 'local.s.x.y', output('local.s[*].x.y')],
    [
      'steps after an index into a splat',
      locals(`  s = { x = { y = ${big} } }`),
      'local.s.x.y',
      output('local.s.*[0].x.y'),
    ],
    ['the longer name of a resource', '', big, output('resource.aws_instance.web.instance_type')],
    ['a module argument that is not a variable', two, 'local.sizes.a', call('  count = local.sizes.a\n')],
    [
      'the iterator of a dynamic block that is called each',
      two,
      'local.sizes.a',
      instance(
        'x',
        '"x"',
        `${forEach('{ b = 1 }')}  dynamic "ebs_block_device" {\n    for_each = { a = 1 }\n    iterator = each\n    content {\n      volume_type = local.sizes[each.key]\n    }\n  }\n`,
      ),
    ],
  ])('sees %s', (_, source, type, extra) => {
    const files = { 'main.tf': source + web(type) + extra, 'm/main.tf': output('1') };
    expect(codes(run(files))).toEqual(['shared-source']);
  });

  it('knows a key that is written in another Unicode form', () => {
    expect(run(locals(`  s = { e\u0301 = ${big} }`) + web('local.s["é"]')).refusals).toEqual([]);
  });

  it.each([`{ a = ${big}, a = ${big} }`, `{ a = ${big}, (local.k) = ${big} }`])('refuses to choose in %s', (map) => {
    expect(codes(run(locals(`  k = "a"\n  s = ${map}`) + web('local.s.a')))).toEqual(['untraceable-expression']);
  });

  it('does not replace a null for which the type has a default', () => {
    const type = 'map(object({ type = string, iops = optional(number, 5000) }))';
    const disk = resource('aws_ebs_volume.d["a"]', { type: 'gp2' });
    const change = [recommend(disk, [{ attribute: 'iops', from: null, to: 3000 }])];
    const source = `variable "d" {\n  type = ${type}\n  default = { a = { type = "gp2", iops = null } }\n}\nresource "aws_ebs_volume" "d" {\n  for_each = var.d\n  iops = each.value.iops\n}\n`;
    expect(codes(run(source, { change }))).toEqual(['untraceable-expression']);
  });

  it('finds every instance of a module that gets the same value', () => {
    const source = `${locals(`  size = ${big}`)}${call(`${forEach('{ p = local.size, q = local.size }')}  size = each.value\n`)}`;
    for (const [own, other] of [
      ['p', 'q'],
      ['q', 'p'],
    ] as const) {
      const files = { 'main.tf': source, 'm/main.tf': variable() + web('var.size') };
      const out = run(files, { change: [inModule(own)], others: [resource(inModule(other))] });
      expect(codes(out)).toEqual(['shared-source']);
    }
  });

  it('tells the same key in two instances of a module apart', () => {
    const files = {
      'main.tf': call(`${forEach(`{ p = { x = ${big} }, q = { x = ${big} } }`)}  size = each.value\n`),
      'm/main.tf': variable() + web('each.value', forEach('var.size')),
    };
    const [p, q] = ['p', 'q'].map((key) => `${inModule(key)}["x"]`);
    expect(run(files, { change: [p!], others: [resource(q!)] }).plans[0]?.plan.affected).toEqual([p]);
  });

  it.each([
    ['local.m[each.key][each.key]', 'toset(["a", "b"])'],
    ['each.value[each.key]', 'local.m'],
  ])('knows that %s never reads two different keys', (type, keys) => {
    const others = ['a', 'b'].map((key) => resource(`aws_instance.x["${key}"]`));
    expect(run(deep + web('local.m.a.b') + instance('x', type, forEach(keys)), { others }).refusals).toEqual([]);
  });

  it('is not held up by data sources that repeat over the keys', () => {
    const data = `data "aws_ami" "x" {\n${forEach('local.sizes')}  name = each.key\n}\n`;
    expect(run(two + web('local.sizes.a') + data).refusals).toEqual([]);
  });

  it('plans two entries of one map separately, with every step once', () => {
    const source = two + web('local.sizes.a') + instance('other', 'local.sizes.b');
    const { plans } = run(source, { change: ['aws_instance.web', 'aws_instance.other'] });
    expect(plans.map(({ plan }) => [plan.affected, plan.trail.length])).toEqual([
      [['aws_instance.web'], 2],
      [['aws_instance.other'], 2],
    ]);
  });

  it('writes keys like Terraform does', () => {
    expect(indexSuffix('\b\f"${')).toBe('["\\u0008\\u000c\\"$${"]');
    expect(indexSuffix('é \u00ad\u{e0001}\\b')).toBe('["é \\u00ad\\U000e0001\\\\b"]');
  });
});

it('gives every resource that shares a value a trail of its own', () => {
  const text = `locals {\n  big = ${big}\n  nodes = { a = local.big, b = local.big }\n}\n`;
  const out = run(text + web('each.value', '  for_each = local.nodes\n'), {
    change: ['aws_instance.web["a"]', 'aws_instance.web["b"]'],
  });
  const trails = splitTrail(out.plans[0]!.plan.trail).map((trail) => trail.slice(-2).map((hop) => hop.description));
  expect(trails).toEqual([
    ['local.nodes["a"]', 'local.big'],
    ['local.nodes["b"]', 'local.big'],
  ]);
});

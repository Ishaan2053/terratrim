import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AttributeChange, ManagedResource, Recommendation } from '../../src/core/types.js';
import { applyEdits, planRevert } from '../../src/terraform/edit.js';
import { planEdits } from '../../src/terraform/trace.js';

const BIG = 'm5.xlarge';
const SMALL = 'm5.large';
const resize: AttributeChange[] = [{ attribute: 'instance_type', from: BIG, to: SMALL }];
const KINDS = { aws_instance: 'ec2', aws_db_instance: 'rds', aws_ebs_volume: 'ebs' } as const;

function resource(address: string, attributes: Record<string, unknown> = { instance_type: BIG }): ManagedResource {
  const parts = address.replace(/\[[^\]]*\]/g, '').split('.');
  const name = parts.pop() ?? '';
  const type = parts.pop() as keyof typeof KINDS;
  const modulePath = parts.filter((_, i) => i % 2 === 1);
  return { address, modulePath, type, name, kind: KINDS[type], id: `id:${address}`, region: 'us-east-1', attributes };
}

const recommend = (r: ManagedResource, changes = resize): Recommendation => ({
  resource: r,
  changes,
  monthlySavingUsd: 1,
  evidence: [],
  caveats: [],
  guards: [],
});

interface Options {
  change?: string[] | Recommendation[];
  others?: ManagedResource[];
  rootDir?: string;
  varFiles?: string[];
}

function run(source: string | Record<string, string>, options: Options = {}) {
  const files = new Map(Object.entries(typeof source === 'string' ? { 'main.tf': source } : source));
  const recommendations = (options.change ?? ['aws_instance.web']).map((c) =>
    typeof c === 'string' ? recommend(resource(c)) : c,
  );
  const resources = [...recommendations.map((r) => r.resource), ...(options.others ?? [])];
  const { rootDir = '.', varFiles = [] } = options;
  const out = planEdits({ files, rootDir, varFiles, resources, recommendations });
  return { ...out, after: out.plans.map((p) => Object.fromEntries(applyEdits(files, p.plan.edits))) };
}

const codes = (out: ReturnType<typeof run>) => out.refusals.map((r) => r.code);
const web = (value: string, extra = '') =>
  `resource "aws_instance" "web" {\n  ami = "x"\n  instance_type = ${value}\n${extra}}\n`;
const variable = (value?: string, name = 'size') =>
  `variable "${name}" {\n${value === undefined ? '' : `  default = ${value}\n`}}\n`;
const big = `"${BIG}"`;
const small = `"${SMALL}"`;

describe('following a value to its source', () => {
  it('edits a literal and nothing else', () => {
    const out = run(web(`${big} # keep`));
    expect(out.refusals).toEqual([]);
    expect(out.after).toEqual([{ 'main.tf': web(`${small} # keep`) }]);
    expect(out.plans[0]?.plan.trail).toEqual([
      { file: 'main.tf', line: 3, description: 'aws_instance.web.instance_type' },
    ]);
  });

  it('follows locals, module arguments and variables, and records the trail', () => {
    const out = run(
      {
        'infra/main.tf': `locals {\n  size = var.size\n}\nmodule "api" {\n  source = "../modules/api"\n  type = local.size\n}\n`,
        'infra/vars.tf': variable(big),
        'modules/api/main.tf': variable(undefined, 'type') + web('var.type'),
      },
      { change: ['module.api.aws_instance.web'], rootDir: './infra/' },
    );
    expect(out.after).toEqual([{ 'infra/vars.tf': variable(small) }]);
    expect(out.plans[0]?.plan.trail).toEqual([
      { file: 'modules/api/main.tf', line: 5, description: 'module.api → aws_instance.web.instance_type' },
      { file: 'infra/main.tf', line: 6, description: 'module.api → var.type' },
      { file: 'infra/main.tf', line: 2, description: 'local.size' },
      { file: 'infra/vars.tf', line: 2, description: 'var.size default' },
    ]);
  });

  it('follows a value through nested modules', () => {
    const files = {
      'main.tf': `module "outer" {\n  source = "./outer"\n  size = ${big}\n}\n`,
      'outer/main.tf': `${variable()}module "inner" {\n  source = "../inner"\n  type = var.size\n}\n`,
      'inner/main.tf': variable(undefined, 'type') + web('var.type'),
    };
    const out = run(files, { change: ['module.outer.module.inner.aws_instance.web'] });
    expect(out.refusals).toEqual([]);
    expect(out.after).toEqual([{ 'main.tf': files['main.tf'].replace(BIG, SMALL) }]);
  });

  it('ignores copies Terraform downloaded, but not files it would merge in', () => {
    const files = { 'main.tf': web(big) };
    expect(run({ ...files, '.terraform/modules/x/main.tf': 'not { valid' }).after).toHaveLength(1);
    for (const path of ['main.tofu', 'extra.tf.json', 'override.tf', 'a_override.tf']) {
      expect(codes(run({ ...files, [path]: '' })), path).toEqual(['untraceable-expression']);
    }
  });

  it('refuses a variable whose own validation might reject the new value', () => {
    const checked = `variable "size" {\n  default = ${big}\n  validation {\n    condition = var.size != ${small}\n  }\n}\n`;
    expect(codes(run(checked + web('var.size')))).toEqual(['shared-source']);
  });

  it('uses the last assignment in Terraform load order', () => {
    const files: Record<string, string> = {
      'main.tf': variable('"a"') + web('var.size'),
      'terraform.tfvars': 'size = "b"\n',
      'b.auto.tfvars': `size = ${big}\n`,
      'a.auto.tfvars': 'size = "c"\n',
      'ignored.tfvars': 'size = "d"\n',
    };
    expect(run(files).after).toEqual([{ 'b.auto.tfvars': `size = ${small}\n` }]);
    const env = { ...files, 'b.auto.tfvars': 'size = "e"\n', 'env/prod.tfvars': `size = ${big}\n` };
    expect(run(env, { varFiles: ['env/prod.tfvars'] }).after).toEqual([{ 'env/prod.tfvars': `size = ${small}\n` }]);
    expect(codes(run(env, { varFiles: ['env/none.tfvars'] }))).toEqual(['untraceable-expression']);
    expect(codes(run({ ...env, 'z.auto.tfvars.json': '{"size":"x"}' }))).toEqual(['untraceable-expression']);
  });

  it('ignores tfvars for variables of child modules', () => {
    const out = run(
      {
        'main.tf': 'module "m" {\n  source = "./m"\n}\n',
        'terraform.tfvars': 'size = "other"\n',
        'm/main.tf': variable(big) + web('var.size'),
      },
      { change: ['module.m.aws_instance.web'] },
    );
    expect(out.after).toEqual([{ 'm/main.tf': variable(small) + web('var.size') }]);
  });

  it.each([
    'var.prod ? "m5.xlarge" : "t3.micro"',
    'lookup(local.sizes, "web")',
    `"m5.\${local.size}"`,
    'local.sizes["web"]',
    'local.sizes.web',
    'each.value',
    'data.aws_ec2_instance_type.x.id',
    'var.undeclared',
    'local.loop',
    'true',
  ])('refuses %s', (expression) => {
    const out = run(
      `locals {\n  loop = local.loop\n  size = "xlarge"\n  sizes = { web = ${big} }\n}\n${web(expression)}`,
    );
    expect(out.plans).toEqual([]);
    expect(codes(out)).toEqual(['untraceable-expression']);
    expect(out.refusals[0]?.detail).toMatch(/main\.tf|not declared/);
  });

  it('refuses a variable that only the environment can set', () => {
    expect(codes(run(variable() + web('var.size')))).toEqual(['untraceable-expression']);
  });

  it.each(['app.terraform.io/x/y', 'git::https://example.com/m.git', 'terraform-aws-modules/ec2-instance/aws'])(
    'refuses the module source %s',
    (source) => {
      const out = run(`module "m" {\n  source = "${source}"\n}\n`, { change: ['module.m.aws_instance.web'] });
      expect(codes(out)).toEqual(['remote-module']);
    },
  );
});

describe('drift', () => {
  it('refuses when source and state disagree', () => {
    expect(codes(run(web(small)))).toEqual(['drift']);
    expect(codes(run(variable('"t3.micro"') + web('var.size')))).toEqual(['drift']);
    expect(codes(run('locals {}\n'))).toEqual(['drift']);
    const stale = recommend(resource('aws_instance.web', { instance_type: 'c5.large' }));
    expect(codes(run(web(big), { change: [stale] }))).toEqual(['drift']);
  });

  it('treats numbers and decimal strings alike and keeps the way they were written', () => {
    const volume = (iops: string) => `resource "aws_ebs_volume" "d" {\n  iops = ${iops}\n}\n`;
    const plan = (source: string, from: string | number) =>
      run(volume(source), {
        change: [recommend(resource('aws_ebs_volume.d', { iops: from }), [{ attribute: 'iops', from, to: 3000 }])],
      });
    expect(plan('"4000"', 4000).after).toEqual([{ 'main.tf': volume('"3000"') }]);
    expect(plan('4000', '4000').after).toEqual([{ 'main.tf': volume('3000') }]);
    expect(codes(plan('"4000 "', 4000))).toEqual(['drift']);
    expect(codes(plan('""', 0))).toEqual(['drift']);
  });
});

describe('configuration that cannot be trusted', () => {
  it.each(['override.tf', 'web_override.tf', 'extra.tf.json'])('refuses beside %s', (name) => {
    expect(codes(run({ 'main.tf': web(big), [name]: '{}' }))).toEqual(['untraceable-expression']);
  });

  it('refuses duplicate definitions', () => {
    const twice = variable(big) + variable(big) + web('var.size');
    expect(codes(run(twice))).toEqual(['untraceable-expression']);
    expect(codes(run({ 'a.tf': web(big), 'b.tf': web(big) }))).toEqual(['untraceable-expression']);
  });

  it.each(['[ami, instance_type]', '["instance_type"]', 'all', '["all"]'])('honours ignore_changes = %s', (value) => {
    const lifecycle = `  lifecycle {\n    ignore_changes = ${value}\n  }\n`;
    expect(codes(run(web(big, lifecycle)))).toEqual(['ignored-by-lifecycle']);
  });

  it('allows ignoring something else', () => {
    expect(run(web(big, '  lifecycle {\n    ignore_changes = [ami, tags["x"]]\n  }\n')).plans).toHaveLength(1);
  });

  it('limits a parse error to the resources that depend on it', () => {
    const files = {
      'main.tf': `${web(big)}module "bad" {\n  source = "./bad"\n}\nmodule "good" {\n  source = "./good"\n}\n`,
      'bad/main.tf': 'resource "aws_instance" {{{',
      'good/main.tf': web(big),
    };
    const change = ['aws_instance.web', 'module.bad.aws_instance.web', 'module.good.aws_instance.web'];
    const out = run(files, { change });
    expect(out.refusals.map((r) => [r.address, r.code])).toEqual([['module.bad.aws_instance.web', 'parse-error']]);
    expect(out.plans.map((p) => p.plan.affected)).toEqual([['aws_instance.web'], ['module.good.aws_instance.web']]);

    const hidden = { ...files, 'bad/main.tf': 'module "g" {\n  source = "../good"\n' };
    expect(run(hidden, { change }).refusals.map((r) => r.code)).toEqual(['parse-error', 'shared-source']);
  });
});

describe('shared sources', () => {
  it('needs every instance of a block to agree', () => {
    const source = web(big, '  count = 2\n');
    const both = run(source, { change: ['aws_instance.web[0]', 'aws_instance.web[1]'] });
    expect(both.plans).toHaveLength(1);
    expect(both.plans[0]?.plan.edits).toHaveLength(1);
    expect(both.plans[0]?.plan.affected).toEqual(['aws_instance.web[0]', 'aws_instance.web[1]']);

    const one = run(source, { change: ['aws_instance.web[0]'], others: [resource('aws_instance.web[1]')] });
    expect(codes(one)).toEqual(['shared-source']);
    expect(one.refusals[0]?.detail).toContain('aws_instance.web[1]');
  });

  it('counts every key of a for_each module, and the same address in another state', () => {
    const files = { 'main.tf': 'module "m" {\n  source = "./m"\n  for_each = local.x\n}\n', 'm/main.tf': web(big) };
    const [x, y] = ['module.m["x"].aws_instance.web', 'module.m["y"].aws_instance.web'];
    expect(run(files, { change: [x!, y!] }).plans[0]?.plan.affected).toEqual([x, y]);
    expect(codes(run(files, { change: [x!], others: [resource(y!)] }))).toEqual(['shared-source']);

    const otherState = { ...resource('aws_instance.web'), id: 'i-other' };
    expect(codes(run(web(big), { others: [otherState] }))).toEqual(['shared-source']);
    expect(
      run(web(big), { change: [recommend(resource('aws_instance.web')), recommend(otherState)] }).plans,
    ).toHaveLength(1);
  });

  it('refuses null passed to a non-nullable variable, and survives a module that calls itself', () => {
    const files = {
      'main.tf': 'module "m" {\n  source = "./m"\n  size = null\n}\n',
      'm/main.tf': `variable "size" {\n  default = ${big}\n  nullable = false\n}\n${web('var.size')}module "again" {\n  source = "../m"\n}\n`,
    };
    expect(codes(run(files, { change: ['module.m.aws_instance.web'] }))).toEqual(['untraceable-expression']);
  });

  const calls = (a: string, b: string) => ({
    'main.tf': `module "a" {\n  source = "./m"\n${a}}\nmodule "b" {\n  source = "./m"\n${b}}\n`,
    'm/main.tf': variable(big) + web('var.size'),
  });
  const a = 'module.a.aws_instance.web';
  const b = 'module.b.aws_instance.web';

  it('knows which module calls really use a default', () => {
    expect(codes(run(calls('', ''), { change: [a], others: [resource(b)] }))).toEqual(['shared-source']);
    expect(run(calls('', ''), { change: [a, b] }).plans).toHaveLength(1);
    const overridden = run(calls('', '  size = "c5.large"\n'), {
      change: [a],
      others: [resource(b, { instance_type: 'c5.large' })],
    });
    expect(overridden.plans[0]?.plan.affected).toEqual([a]);
  });

  it('plans independent arguments separately and without overlap', () => {
    const out = run(calls(`  size = ${big}\n`, `  size = ${big}\n`), { change: [a, b] });
    expect(out.plans.map((p) => p.plan.affected)).toEqual([[a], [b]]);
    const [first, second] = out.plans.map((p) => p.plan.edits[0]);
    expect(first!.end).toBeLessThan(second!.start);
  });

  it('spreads a refusal to everything that shares the value', () => {
    const files = {
      'main.tf': `${variable(big)}${web('var.size')}resource "aws_instance" "db" {\n  instance_type = var.size\n  lifecycle {\n    ignore_changes = all\n  }\n}\n`,
    };
    const out = run(files, { change: ['aws_instance.web', 'aws_instance.db'] });
    expect(out.plans).toEqual([]);
    expect(codes(out).sort()).toEqual(['ignored-by-lifecycle', 'shared-source']);
  });

  it.each([
    'output "size" {\n  value = var.size\n}\n',
    'resource "aws_launch_template" "t" {\n  instance_type = var.size\n}\n',
    `locals {\n  name = "web-\${var.size}"\n}\n`,
    'locals {\n  sizes = { a = var.size }\n}\n',
    'locals {\n  alias = var.size\n}\noutput "size" {\n  value = local.alias\n}\n',
    'module "x" {\n  source = "example/remote/aws"\n  size = var.size\n}\n',
    'module "x" {\n  source = "./x"\n  size = var.size\n}\n',
    'resource "aws_instance" "other" {\n  instance_type = var.size\n}\n',
    'output "read" {\n  value = aws_instance.web.instance_type\n}\n',
    'output "read" {\n  value = aws_instance.web\n}\n',
    'resource "aws_eip" "e" {\n  lifecycle {\n    replace_triggered_by = [aws_instance.web]\n  }\n}\n',
  ])('refuses when the value also reaches %s', (extra) => {
    const out = run({
      'main.tf': variable(big) + web('var.size'),
      'extra.tf': extra,
      'x/main.tf': `${variable()}output "o" {\n  value = var.size\n}\n`,
    });
    expect(codes(out)).toEqual(['shared-source']);
    if (!extra.includes('"other"')) expect(out.refusals[0]?.detail).toMatch(/(extra|x\/main)\.tf:\d+/);
  });

  it('does not mistake other mentions of the resource for a use', () => {
    const extra =
      'output "ids" {\n  value = [for i in aws_instance.web : i.id]\n}\noutput "ip" {\n  value = aws_instance.web[0].private_ip\n}\nmoved {\n  from = aws_instance.old\n  to = aws_instance.web\n}\n';
    expect(run(web(big) + extra).refusals).toEqual([]);
  });

  it('refuses a module that another root in the repository also calls', () => {
    const files = {
      'prod/main.tf': 'module "a" {\n  source = "../m"\n}\n',
      'staging/main.tf': 'module "a" {\n  source = "../m"\n}\n',
      'm/main.tf': web(big),
    };
    expect(codes(run(files, { change: [a], rootDir: 'prod' }))).toEqual(['shared-source']);
  });
});

describe('adding attributes', () => {
  const gp3: AttributeChange[] = [
    { attribute: 'type', from: 'gp2', to: 'gp3' },
    { attribute: 'iops', from: null, to: 4000 },
    { attribute: 'throughput', from: null, to: 250 },
  ];
  const disk = (address = 'aws_ebs_volume.d', changes = gp3) =>
    recommend(resource(address, { type: 'gp2', iops: 4000, size: 1500 }), changes);

  it('follows the anchor with its indentation, alignment and line endings', () => {
    const before = 'resource "aws_ebs_volume" "d" {\r\n\ttype       = "gp2" # fast\r\n\tsize       = 1500\r\n}\r\n';
    const out = run(before, { change: [disk()] });
    expect(out.refusals).toEqual([]);
    expect(out.after).toEqual([
      {
        'main.tf': before.replace('"gp2" # fast\r\n', '"gp3" # fast\r\n\tiops       = 4000\r\n\tthroughput = 250\r\n'),
      },
    ]);
  });

  it('refuses when the anchor is set outside the block', () => {
    const source = `${variable('"gp2"')}resource "aws_ebs_volume" "d" {\n  type = var.size\n}\n`;
    expect(codes(run(source, { change: [disk()] }))).toEqual(['untraceable-expression']);
  });

  it.each([
    'resource "aws_ebs_volume" "d" { type = "gp2" }\n',
    'resource "aws_ebs_volume" "d" {\n  type = "gp2" /* a\n  b */\n}\n',
  ])('refuses when there is no safe place in %j', (source) => {
    expect(codes(run(source, { change: [disk()] }))).toEqual(['untraceable-expression']);
  });

  it('uses an attribute that is already there', () => {
    const block = (type: string, rest: string) => `resource "aws_ebs_volume" "d" {\n  type = "${type}"\n${rest}}\n`;
    const out = run(block('gp2', '  iops = null\n  throughput = 250\n'), { change: [disk()] });
    expect(out.after).toEqual([{ 'main.tf': block('gp3', '  iops = 4000\n  throughput = 250\n') }]);
    expect(codes(run(block('gp2', '  iops = 1\n'), { change: [disk()] }))).toEqual(['drift']);
  });

  it('refuses when instances of one block need different values', () => {
    const source = 'resource "aws_ebs_volume" "d" {\n  count = 2\n  type = "gp2"\n}\n';
    const change = [disk('aws_ebs_volume.d[0]'), disk('aws_ebs_volume.d[1]', gp3.slice(0, 2))];
    const out = run(source, { change });
    expect(out.plans).toEqual([]);
    expect(codes(out)).toEqual(['shared-source', 'shared-source']);
  });
});

describe('random configurations', () => {
  // A chain of names from the resource up to a literal, optionally through a module, amid arbitrary neighbours.
  const link = fc.constantFrom('local', 'var');
  const noise = fc.constantFrom<(n: number) => string>(
    () => '',
    () => '# { "unbalanced\n',
    (n) => `locals {\n  other_${n} = ${big}\n}\n`,
    (n) => `resource "null_resource" "n${n}" {\n  triggers = { a = "\${path.module}" }\n}\n`,
    (n) => `locals {\n  doc_${n} = <<-EOT\n    instance_type = "m5.xlarge"\n  EOT\n}\n`,
  );
  const config = fc.record({
    links: fc.array(link, { maxLength: 4 }),
    inModule: fc.boolean(),
    tfvars: fc.boolean(),
    crlf: fc.boolean(),
    noise: fc.array(noise, { minLength: 6, maxLength: 6 }),
  });

  function build(c: typeof config extends fc.Arbitrary<infer T> ? T : never) {
    const files: Record<string, string> = {};
    let n = 0;
    const add = (file: string, text: string) => {
      const filler = c.noise[n % c.noise.length]?.(n++) ?? '';
      files[file] = (files[file] ?? '') + filler + text;
    };
    let value = big;
    const last = c.links.length - 1;
    c.links.forEach((kind, i) => {
      if (kind === 'local') {
        add('main.tf', `locals {\n  v${i} = ${value}\n}\n`);
      } else if (i === 0 && c.tfvars) {
        add('vars.tf', variable('"unused"', 'v0'));
        files['terraform.tfvars'] = `other = 1\nv0 = ${big} # note\n`;
      } else if (i === 0) {
        add('vars.tf', variable(value, 'v0'));
      } else {
        // Only a literal can be a default, so a later variable has to be a local.
        add('main.tf', `locals {\n  v${i} = ${value}\n}\n`);
        c.links[i] = 'local';
      }
      value = `${c.links[i]}.v${i}`;
    });
    if (c.inModule) {
      add('main.tf', `module "m" {\n  source = "./m"\n  size = ${value}\n}\n`);
      add('m/main.tf', variable() + web('var.size'));
    } else {
      add('main.tf', web(last >= 0 ? value : big));
    }
    if (c.crlf) for (const file of Object.keys(files)) files[file] = files[file]!.replaceAll('\n', '\r\n');
    return { files, address: `${c.inModule ? 'module.m.' : ''}aws_instance.web` };
  }

  it('changes one literal, keeps every other byte, traces to the target and can be undone', () => {
    fc.assert(
      fc.property(config, (c) => {
        const { files, address } = build(c);
        const out = run(files, { change: [address] });
        expect(out.refusals).toEqual([]);
        const edit = out.plans[0]!.plan.edits[0]!;
        expect(out.plans[0]!.plan.edits).toHaveLength(1);
        const before = files[edit.file]!;
        const after = out.after[0]![edit.file]!;
        expect(Object.keys(out.after[0]!)).toEqual([edit.file]);
        expect(before.slice(edit.start, edit.end)).toBe(big);
        expect(after).toBe(before.slice(0, edit.start) + small + before.slice(edit.end));

        const back = recommend(resource(address, { instance_type: SMALL }), [
          { attribute: 'instance_type', from: SMALL, to: BIG },
        ]);
        expect(run({ ...files, ...out.after[0] }, { change: [back] }).after).toEqual([{ [edit.file]: before }]);

        const base = new Map(Object.entries(files));
        const head = new Map([...base, [edit.file, `# later\n${after}`]]);
        expect(planRevert(base, [edit], head)?.get(edit.file)).toBe(`# later\n${before}`);
      }),
    );
  });
});

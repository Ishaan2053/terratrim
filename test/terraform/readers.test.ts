// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import { describe, expect, it } from 'vitest';
import { big, codes, run, web } from './planning.js';

const local = (value: string) => `locals {\n  x = ${value}\n}\n`;

describe('a resource read as a whole', () => {
  it.each([
    '{ for k, v in aws_instance.web : k => v }',
    '[for v in aws_instance.web : v]',
    '[for v in aws_instance.web : v.instance_type]',
    '[for v in aws_instance.web : v["id"]]',
    '[for v in aws_instance.web : v.id if v.instance_type != ""]',
    '[for v in aws_instance.web : [for w in [v] : w.id]]',
    'merge({}, { w = aws_instance.web })',
    'sha1(jsonencode(aws_instance.web))',
    'values(aws_instance.web)[*].instance_type',
    'values(aws_instance.web)',
    'element(aws_instance.web, 0)["instance_type"]',
    '{ w = aws_instance.web }',
    'aws_instance.web["instance_type"]',
  ])('refuses %s', (value) => {
    expect(codes(run(web(big) + local(value)))).toEqual(['shared-source']);
  });

  it.each([
    '[for i in aws_instance.web : i.id]',
    '{ for k, v in aws_instance.web : k => v.private_ip if v.ami != "" }',
    '{ for k, v in aws_instance.web : k => "x" }',
    'length(aws_instance.web)',
    'length( aws_instance.web ) > 0 ? "a" : "b"',
    'toset(keys(aws_instance.web))',
    'values(aws_instance.web)[*].id',
    'element(aws_instance.web, 0).id',
    'one(aws_instance.web[*]).id',
    'join(",", aws_instance.web[*].id)',
    '{ ids = join(",", [for i in aws_instance.web : i.id]), n = length(aws_instance.web) }',
    '"${aws_instance.web.id}:80"',
  ])('allows %s', (value) => {
    expect(run(web(big) + local(value)).refusals).toEqual([]);
  });
});

describe('a resource with several instances that is read as a whole', () => {
  const several = web(big, '  for_each = toset(["a", "c"])\n');
  const other = web('"c5.large"').replace('"web"', '"b"');
  const heredoc = (body: string) => `<<-EOT\n${body}\n  EOT`;
  const plan = (value: string) =>
    run(several + other + local(value), { change: ['aws_instance.web["a"]', 'aws_instance.web["c"]'] });

  it.each([
    '[for i in values(aws_instance.web) : i.id]',
    '[for s in [aws_instance.web["a"], aws_instance.b] : s.id]',
    '[for s in [aws_instance.web["a"], aws_instance.b,] : s.id]',
    '[for s in concat(aws_instance.web, aws_instance.b) : s.id]',
    '[for s in concat(values(aws_instance.web), [aws_instance.b]) : s.id]',
    '{ for k, s in merge(aws_instance.web, {}) : k => s.id if s.ami != "" }',
    '[\n    for s in [\n      aws_instance.web["a"], # the first\n      aws_instance.b\n    ] : s.id\n  ]',
    heredoc('%{ for name, i in aws_instance.web ~}\n${name} ${i.private_ip}\n%{ endfor ~}'),
    '"%{ for i in values(aws_instance.web) }${i.id}%{ endfor }"',
    'aws_instance.web["a"] == null ? "" : aws_instance.web["a"].id',
    'null != aws_instance.web["a"] ? aws_instance.web["a"].id : ""',
    'merge(aws_instance.web, {})["a"].id',
    'lookup(aws_instance.web, "a", null).id',
    'tolist(values(aws_instance.web))[0].id',
    'length(values(aws_instance.web))',
    '[aws_instance.web["a"], aws_instance.b][*].id',
    '[for s in [aws_instance.web.0, aws_instance.b] : s.id]',
    'aws_instance.web["a].instance_type"].id',
    'aws_instance.web.0.id',
    'aws_instance.web.*.id',
  ])('allows %s', (value) => {
    expect(plan(value).refusals).toEqual([]);
  });

  it.each([
    '[for i in values(aws_instance.web) : i]',
    '[for i in values(aws_instance.web) : i.instance_type]',
    '[for s in [aws_instance.web["a"], aws_instance.b] : s["instance_type"]]',
    // The loop variable holds every instance here, so `s.a` is one of them.
    '[for s in [aws_instance.web] : s.a.instance_type]',
    '[for s in [values(aws_instance.web)] : s.id]',
    '[for s in merge({ x = aws_instance.web }, {}) : s.id]',
    '[for v in aws_instance.web["a"] : v.id]',
    '[for s in sort(aws_instance.web) : s.id]',
    '[for s in local.all[aws_instance.web["a"]] : s.id]',
    heredoc('%{ for i in aws_instance.web ~}\n${i.instance_type}\n%{ endfor ~}'),
    heredoc('%{ for i in aws_instance.web ~}\n${jsonencode(i)}\n%{ endfor ~}'),
    'aws_instance.web["a"] == aws_instance.b',
    'aws_instance.web["a].b"].instance_type',
    'aws_instance.web[replace("a[", "[", "")].instance_type',
    'aws_instance.web["a"] /* .id */ .instance_type',
    'length(aws_instance.web["a"]["instance_type"])',
    'merge(aws_instance.web["a"], {})["instance_type"]',
    'merge(aws_instance.web["a"], {}).instance_type',
    'merge(aws_instance.web, {}).a.instance_type',
    'lookup(aws_instance.web, "a").instance_type',
    'lookup(aws_instance.web["a"], "instance_type")',
    'tolist(values(aws_instance.web))[0].instance_type',
    '"%{ if aws_instance.web["a"] == null }%{ else }${jsonencode(aws_instance.web)}%{ endif }"',
  ])('refuses %s', (value) => {
    expect(new Set(codes(plan(value)))).toEqual(new Set(['shared-source']));
  });

  it('does not claim to know that the size is read', () => {
    expect(plan('jsonencode(aws_instance.web)').refusals[0]?.detail).toMatch(
      /^aws_instance\.web is used as a whole at main\.tf:\d+, so its instance_type may be read there$/,
    );
    expect(plan('aws_instance.web["a"].instance_type').refusals[0]?.detail).toContain('instance_type is also read at');
  });
});

describe('conditions on the resource itself', () => {
  const postcondition = (condition: string) =>
    web(
      big,
      `  lifecycle {\n    postcondition {\n      condition = ${condition}\n      error_message = "no"\n    }\n  }\n`,
    );

  it.each([`self.instance_type == ${big}`, 'length(jsonencode(self)) > 0'])(
    'refuses a postcondition with %s',
    (condition) => {
      expect(codes(run(postcondition(condition)))).toEqual(['shared-source']);
    },
  );

  it('allows other uses of self', () => {
    expect(run(postcondition('self.private_ip != ""')).refusals).toEqual([]);
    const provisioner = '  provisioner "local-exec" {\n    command = "echo ${self.instance_type}"\n  }\n';
    expect(run(web(big, provisioner)).refusals).toEqual([]);
    const other = postcondition(`self.instance_type == ${big}`).replace('"web"', '"other"');
    expect(run(web(big) + other).refusals).toEqual([]);
  });
});

describe('attributes that change with the size', () => {
  it.each([
    'aws_instance.web.public_ip',
    'aws_instance.web[*].public_dns',
    'aws_instance.web.cpu_options[0].core_count',
  ])('refuses a reader of %s', (value) => {
    const out = run(web(big) + local(value));
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toContain('changes with instance_type');
  });
});

describe('data sources that wait for the resource', () => {
  const data = (body: string) => `data "aws_arn" "d" {\n${body}\n}\n`;
  const on = (...names: string[]) => `depends_on = [${names.join(', ')}]`;
  const module = (name: string, body = '') => `module "${name}" {\n  source = "./${name}"\n${body}\n}\n`;
  const provider = 'provider "helm" {\n host = aws_instance.web.private_ip\n}\n';
  const condition = 'lifecycle {\n postcondition {\n condition = self.region != ""\n error_message = "no"\n }\n }';

  it.each<[string, string, Record<string, string>?]>([
    ['a direct reference', data('arn = aws_instance.web.arn')],
    ['depends_on', data(on('aws_instance.web'))],
    ['depends_on a local', local('aws_instance.web.id') + data(on('local.x'))],
    ['a condition, which looks further', local('aws_instance.web.id') + data(`arn = local.x\n${condition}`)],
    ['a module around it', module('m', on('aws_instance.web')), { 'm/main.tf': data('') }],
    [
      'a module two levels up',
      module('m', on('aws_instance.web')),
      { 'm/main.tf': module('n'), 'm/n/main.tf': data('') },
    ],
    [
      'a chain of modules',
      module('m', 'id = aws_instance.web.id') + module('n', on('module.m')),
      { 'm/main.tf': 'variable "id" {}\noutput "o" {\n value = var.id\n}\n', 'n/main.tf': data('') },
    ],
    [
      'the provider of a resource in a module',
      `${provider}${module('m')}${data(on('module.m'))}`,
      { 'm/main.tf': 'resource "helm_release" "x" {}\n' },
    ],
    ['its own provider and a condition', provider + data(condition)],
    ['a module that is not read', `module "m" {\n source = "a/b/aws"\n ${on('aws_instance.web')}\n}\n`],
  ])('refuses %s', (_name, text, more = {}) => {
    expect(codes(run({ 'main.tf': web(big) + text, ...more }))).toEqual(['shared-source']);
  });

  it('is noticed for a resource inside the module that is waited for', () => {
    const files = { 'main.tf': module('m') + data(on('module.m')), 'm/main.tf': web(big) };
    expect(codes(run(files, { change: ['module.m.aws_instance.web'] }))).toEqual(['shared-source']);
  });

  it.each<[string, string, Record<string, string>?]>([
    ['a reference through a local', local('aws_instance.web.id') + data('arn = local.x')],
    ['its own provider', provider + data('')],
    ['another resource', web(big).replace('"web"', '"b"') + data(on('aws_instance.b'))],
    ['a module without data', module('m', on('aws_instance.web')), { 'm/main.tf': 'output "o" {\n value = 1\n}\n' }],
    ['an unrelated module', module('m') + module('n', on('module.m')), { 'm/main.tf': '', 'n/main.tf': data('') }],
    [
      'another output of a module that knows the resource',
      `${module('m', 'id = aws_instance.web.id')}locals {\n  y = module.m.one\n}\n${data(on('local.y'))}`,
      { 'm/main.tf': 'variable "id" {}\noutput "o" {\n value = var.id\n}\noutput "one" {\n value = 1\n}\n' },
    ],
  ])('allows %s', (_name, text, more = {}) => {
    expect(run({ 'main.tf': web(big) + text, ...more }).refusals).toEqual([]);
  });
});

describe('actions of the resource', () => {
  const plan = (events: string) =>
    run(web(big, `  lifecycle {\n    action_trigger {\n      events = ${events}\n    }\n  }\n`));

  it.each(['[after_update]', '[after_create, before_update]', 'var.events', '[]'])('refuses events = %s', (events) => {
    expect(codes(plan(events))).toEqual(['shared-source']);
  });

  it('allows those that only run at creation', () => {
    expect(plan('[before_create, after_create]').refusals).toEqual([]);
  });
});

describe('files that are read as files', () => {
  const dir = '$' + '{path.module}';
  const plan = (value: string, more: Record<string, string> = {}, rootDir = 'web') =>
    run({ 'web/main.tf': web(big) + local(value), ...more }, { rootDir });

  it.each([
    `filesha1("${dir}/main.tf")`,
    'filemd5("main.tf")',
    `filesha1("\${path.root}/main.tf")`,
    `sha1(join("", [for f in fileset(path.module, "*.tf") : filesha1("${dir}/\${f}")]))`,
    'fileset(".", "**")',
    `fileset("${dir}/../web", "*.{tf,json}")`,
    'fileset(var.dir, "**")',
    'filesha1(abspath("main.tf"))',
    'filesha1(format("%s.tf", "main"))',
    `{ source_dir = path.module }`,
    `{ filename = "${dir}/main.tf" }`,
  ])('refuses %s', (value) => {
    const out = plan(value);
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toContain('as a file');
  });

  it.each([
    'file(var.public_key)',
    `filebase64sha256("${dir}/app.zip")`,
    `templatefile("${dir}/\${var.name}.sh.tpl", { a = "b" })`,
    `{ for f in fileset("${dir}/src", "**") : f => filemd5("${dir}/src/\${f}") }`,
    `fileset(path.module, "policies/*")`,
    `fileset(path.module, "**/*.json")`,
    `filesha1("${dir}/other.tf")`,
    `{ source_dir = "${dir}/src" }`,
    `{ filename = "${dir}/app.zip" }`,
    '"file(main.tf)"',
  ])('allows %s', (value) => {
    expect(plan(value).refusals).toEqual([]);
  });

  it('looks everywhere, and for var files too', () => {
    const other = { 'other/main.tf': local('filesha1("../web/main.tf")') };
    expect(codes(plan('1', other))).toEqual(['shared-source']);
    expect(plan('1', { 'other/main.tf': local(`filesha1("${dir}/main.tf")`) }).refusals).toEqual([]);
    const json = { 'other/main.tf.json': '{"locals": {"x": "${filesha1(\\"../web/main.tf\\")}"}}' };
    expect(codes(plan('1', json))).toEqual(['shared-source']);
    const files = {
      'main.tf': `variable "size" {}\n${web('var.size')}${local('filemd5("terraform.tfvars")')}`,
      'terraform.tfvars': `size = ${big}\n`,
    };
    expect(codes(run(files))).toEqual(['shared-source']);
  });
});

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import * as fc from 'fast-check';

/**
 * Configurations to compare with Terraform. All of them are planned at once, in one root module, so `_X` in every name
 * stands for the number of the configuration. The files of the root module are in `infra`.
 *
 * Names say what has to happen. Every size gets a recommendation, except where the address contains `keep`. It must be
 * edited, or refused if the address contains `refuse`.
 */
export type Files = Record<string, string>;

export const ROOT = 'infra';
export const VAR_FILE = 'prod.tfvars';

const variable = (name: string, body = '') => `variable "${name}_X" {\n${body}\n}\n`;
const locals = (body: string) => `locals {\n${body}\n}\n`;
const volume = (name: string, size: string, extra = '') =>
  `resource "aws_ebs_volume" "${name}_X" {
  availability_zone = "us-east-1a"
  snapshot_id       = "snap-1"
  size              = ${size}
${extra}}
`;
const instance = (name: string, type: string, extra = '') =>
  `resource "aws_instance" "${name}_X" {\n  ami = "ami-1"\n  instance_type = ${type}\n${extra}}\n`;
const call = (name: string, module: string, body = '') => `module "${name}_X" {\n  source = "${module}"\n${body}\n}\n`;
/** A module with one volume, whose size is its variable. */
const sized = (body = '') => variable('size', body) + volume('v', 'var.size_X');

const MODULE = '../modules/m_X';
const main = `${ROOT}/main.tf`;
const [tfvars, hiddenAuto, firstAuto, lastAuto, given] = [
  'terraform.tfvars',
  '.z.auto.tfvars',
  'a.auto.tfvars',
  'b.auto.tfvars',
  VAR_FILE,
].map((name) => `${ROOT}/${name}`) as [string, string, string, string, string];
/** In the order in which Terraform reads them. */
const VAR_FILES = [tfvars, hiddenAuto, firstAuto, lastAuto, given];

const withModule = (root: string, module: string): Files => ({ [main]: root, 'modules/m_X/main.tf': module });

export const handwritten: Record<string, Files> = {
  'literals of every kind of resource': {
    [main]: [
      volume('number', '10'),
      volume('string', '"11"'),
      volume('exponent', '1.2e1'),
      instance('type', '"m5.xlarge"', '  root_block_device {\n    volume_size = 13\n  }\n'),
      'resource "aws_db_instance" "class_X" {\n  instance_class = "db.m5.xlarge"\n}\n',
    ].join(''),
  },
  'the last var file wins': {
    [main]: ['a', 'b', 'c', 'd', 'e', 'f']
      .map((name, i) => variable(name, `default = ${10 + i}`) + volume(name, `var.${name}_X`))
      .join(''),
    ...Object.fromEntries(
      VAR_FILES.map((file, i) => [
        file,
        ['b', 'c', 'd', 'e', 'f']
          .slice(i)
          .map((name) => `${name}_X = ${20 + i * 10}\n`)
          .join(''),
      ]),
    ),
  },
  'files that Terraform does not read': {
    'infra/other.tfvars': 'size_X = 11\n',
    [main]: variable('size', 'default = 10') + volume('v', 'var.size_X'),
    'modules/m_X/main.tf': volume('v', '12'),
    'modules/m_X/._main.tf': volume('v', '13'),
    'infra/call_X.tf': call('m', MODULE),
  },
  'var files do not reach into modules': {
    ...withModule(variable('size', 'default = 1') + call('m', MODULE), sized('default = 10')),
    [tfvars]: 'size_X = 11\n',
  },
  'null from a var file': {
    [main]: [
      variable('nullable', 'default = 10') + volume('nullable', 'var.nullable_X'),
      variable('strict', 'default = 11\nnullable = false') + volume('refuse_strict', 'var.strict_X'),
    ].join(''),
    [tfvars]: 'nullable_X = null\nstrict_X = null\n',
  },
  'null for a module': withModule(
    call('nullable', MODULE, 'size_X = null') + call('literal', MODULE, 'size_X = 11') + call('default', MODULE),
    sized('default = 10'),
  ),
  'null for a module that does not take it': withModule(
    call('refuse_null', MODULE, 'size_X = null') + call('refuse_default', MODULE) + call('n', MODULE, 'size_X = 11'),
    sized('default = 10\nnullable = false'),
  ),
  'converted types': {
    [main]:
      variable('text', 'type = string\ndefault = 10') +
      volume('text', 'var.text_X') +
      variable('number', 'type = number\ndefault = "011"') +
      volume('number', 'var.number_X'),
  },
  'a chain of locals': {
    [main]: locals('a_X = 10\nb_X = local.a_X\nc_X = local.b_X') + volume('v', 'local.c_X') + volume('w', 'local.a_X'),
  },
  'nested modules': {
    [main]: locals('size_X = 10') + call('outer', MODULE, 'size_X = local.size_X'),
    'modules/m_X/main.tf':
      variable('size') + locals('l_X = var.size_X') + call('inner', '../n_X', 'size_X = local.l_X'),
    'modules/n_X/main.tf': sized('default = 11'),
  },
  'a module that is used twice': withModule(
    call('keep', MODULE, 'size_X = 11') + call('default', MODULE),
    sized('default = 10'),
  ),
  'a literal in a module that is used twice': withModule(
    call('keep', MODULE) + call('refuse', MODULE),
    volume('v', '10'),
  ),
  'several instances': withModule(
    volume('count', '10', '  count = 2\n') +
      volume('each', '11', '  for_each = toset(["a", "b.c"])\n') +
      call('count', MODULE, 'count = 2\nsize_X = 12') +
      call('each', MODULE, 'for_each = { "x[0]" = 1, y = 2 }\nsize_X = 13'),
    sized(),
  ),
  'a size for each instance': withModule(
    volume('refuse_each', 'each.value', '  for_each = { a = 10, b = 11 }\n') +
      volume('refuse_count', '10 + count.index', '  count = 2\n') +
      call('refuse_call', MODULE, 'for_each = { a = 12, b = 13 }\nsize_X = each.value'),
    sized(),
  ),
  'a shared value': {
    [main]: locals('size_X = 10') + volume('refuse', 'local.size_X') + volume('keep', 'local.size_X'),
  },
  'other readers': {
    [main]: [
      `${volume('refuse', '10')}resource "terraform_data" "a_X" {\n  input = aws_ebs_volume.refuse_X.size\n}\n`,
      locals('size_X = 11') + volume('refuse_local', 'local.size_X'),
      'resource "terraform_data" "b_X" {\n  input = "size ${local.size_X}"\n}\n',
      `${volume('other', '12')}resource "terraform_data" "c_X" {\n  input = aws_ebs_volume.other_X.type\n}\n`,
    ].join(''),
  },
  'an override file': {
    ...withModule(call('refuse', MODULE), sized('default = 10')),
    'modules/m_X/size_override.tf': 'variable "size_X" {\n  default = 11\n}\n',
  },
  'a var file in JSON': {
    [main]: variable('size', 'default = 10') + volume('refuse', 'var.size_X') + volume('v', '11'),
    'infra/terraform.tfvars.json': '{ "size_X": 12 }',
  },
  expressions: {
    [main]: [
      variable('sizes', 'default = { big = 10 }') + volume('refuse_object', 'var.sizes_X.big'),
      volume('refuse_condition', 'true ? 11 : 12'),
      volume('refuse_call', 'max(13, 14)'),
      variable('size', 'default = 15') + volume('refuse_text', '"1${var.size_X}"'),
    ].join(''),
  },
  wrappers: {
    [main]: [
      variable('size', 'default = "${10}"') + locals('size_X = (var.size_X)'),
      volume('v', '"${local.size_X}"') + volume('w', '("${(11)}")') + volume('text', '"${"12"}"'),
      variable('strict', 'default = 13\nnullable = false') + call('m', MODULE, 'size_X = "${(var.strict_X)}"'),
      call('null', MODULE, 'size_X = (null)'),
    ].join(''),
    'modules/m_X/main.tf': sized('default = 14'),
  },
  'attributes that are added': {
    [main]: volume('v', '10', '  type              = "gp2"\n'),
  },
  'Windows line endings': withModule(call('m', MODULE), `\uFEFF${sized('default = 10')}`.replaceAll('\n', '\r\n')),
};

/** Modules that call each other, with sizes that travel through variables and locals. Every literal is different. */
export const generated: fc.Arbitrary<Files> = fc.gen().map((g) => {
  const pick = <T>(...options: T[]): T => g(fc.constantFrom<T[]>, ...options);
  const upTo = (max: number) => g(fc.nat, { max });
  const chance = (percent: number) => upTo(99) >= 100 - percent;
  const files: Files = {};
  let last = 10;
  const literal = () => (chance(20) ? `"${++last}"` : `${++last}`);
  const keep = () => (chance(8) ? 'keep' : 'v');

  const depth = upTo(2);
  const callable: { dir: string; variables: { name: string; optional: boolean }[] }[] = [];
  for (let level = depth; level >= 0; level--) {
    const isRoot = level === 0;
    const names: string[] = [];
    const value = () => {
      if (chance(4)) return 'null';
      if (names.length === 0 || chance(20)) return literal();
      const name = pick(...names);
      if (chance(4)) return pick(`tonumber(${name})`, `true ? ${name} : null`);
      return chance(15) ? pick(`(${name})`, `"\${${name}}"`) : name;
    };

    let text = '';
    const variables = Array.from({ length: upTo(isRoot ? 3 : 2) }, (_, i) => {
      const name = `s${i}`;
      const nullable = !chance(25);
      const optional = !nullable || chance(70);
      const settings = [
        ...(optional ? [`default = ${nullable && chance(10) ? 'null' : literal()}`] : []),
        ...(nullable ? [] : ['nullable = false']),
        ...(chance(40) ? [`type = ${pick('number', 'string')}`] : []),
      ];
      text += variable(name, settings.join('\n'));
      const assigned = isRoot ? VAR_FILES.filter(() => chance(25)) : [];
      if (isRoot && !optional && assigned.length === 0) assigned.push(pick(...VAR_FILES));
      for (const file of assigned) {
        files[file] = `${files[file] ?? ''}${name}_X = ${chance(10) ? 'null' : literal()}\n`;
      }
      return { name, optional };
    });
    names.push(...variables.map(({ name }) => `var.${name}_X`));
    for (let i = upTo(3); i > 0; i--) {
      text += locals(`l${i}_X = ${value()}`);
      names.push(`local.l${i}_X`);
    }
    const several = () => (chance(15) ? `  ${pick('count = 2', 'for_each = toset(["a", "b.c"])')}\n` : '');
    for (let i = upTo(2); i >= 0; i--) text += volume(`${keep()}${i}`, value(), several());
    if (names.length > 0 && chance(8)) {
      text += `resource "terraform_data" "reader_X" {\n  input = ${pick(...names)}\n}\n`;
    }
    for (const [i, { dir, variables: wanted }] of callable.entries()) {
      for (let n = upTo(2); n > 0; n--) {
        const passed = wanted.filter(({ optional }) => !optional || chance(60));
        const values = passed.map(({ name }) => `${name}_X = ${value()}\n`).join('');
        text += call(`${keep()}${i}${n}`, `../${isRoot ? 'modules/' : ''}${dir}`, several() + values);
      }
    }
    const dir = `m${level}_X`;
    files[isRoot ? main : `modules/${dir}/main.tf`] = text;
    callable.push({ dir, variables });
  }
  return files;
});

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

export const variable = (name: string, body = '') => `variable "${name}_X" {\n${body}\n}\n`;
export const locals = (body: string) => `locals {\n${body}\n}\n`;
export const volume = (name: string, size: string, extra = '') =>
  `resource "aws_ebs_volume" "${name}_X" {
  availability_zone = "us-east-1a"
  snapshot_id       = "snap-1"
  size              = ${size}
${extra}}
`;
export const instance = (name: string, type: string, extra = '') =>
  `resource "aws_instance" "${name}_X" {\n  ami = "ami-1"\n  instance_type = ${type}\n${extra}}\n`;
export const call = (name: string, module: string, body = '') =>
  `module "${name}_X" {\n  source = "${module}"\n${body}\n}\n`;
/** A module with one volume, whose size is its variable. */
export const sized = (body = '') => variable('size', body) + volume('v', 'var.size_X');

export const MODULE = '../modules/m_X';
export const main = `${ROOT}/main.tf`;
const [tfvars, hiddenAuto, firstAuto, lastAuto, given] = [
  'terraform.tfvars',
  '.z.auto.tfvars',
  'a.auto.tfvars',
  'b.auto.tfvars',
  VAR_FILE,
].map((name) => `${ROOT}/${name}`) as [string, string, string, string, string];
/** In the order in which Terraform reads them. */
const VAR_FILES = [tfvars, hiddenAuto, firstAuto, lastAuto, given];

export const withModule = (root: string, module: string): Files => ({ [main]: root, 'modules/m_X/main.tf': module });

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
    volume('each', 'each.value', '  for_each = { a = 10, b = 11 }\n') +
      volume('refuse_count', '10 + count.index', '  count = 2\n') +
      call('call', MODULE, 'for_each = { a = 12, b = 13 }\nsize_X = each.value'),
    sized(),
  ),
  'steps into maps': {
    [main]: [
      locals('sizes_X = {\n  web = 10\n  "a.b" = 11\n  "é\\"$${x}" = 12\n  deep = { x = { y = 13 } }\n  "1" = 14\n}'),
      volume('name', 'local.sizes_X.web') + volume('key', 'local.sizes_X["a.b"]'),
      volume('odd', 'local.sizes_X["e\u0301\\"$${x}"]') + volume('deep', 'local.sizes_X["deep"].x["y"]'),
      volume('digit', 'local.sizes_X["1"]'),
    ].join(''),
  },
  'two keys of one map, and one key twice': {
    [main]: [
      locals('sizes_X = { a = 10, b = 11, c = 12, d = 13 }'),
      volume('a', 'local.sizes_X.a') + volume('keep_b', 'local.sizes_X.b'),
      volume('c1', 'local.sizes_X.c') + volume('c2', 'local.sizes_X["c"]'),
      volume('refuse_d', 'local.sizes_X.d') + volume('keep_d', 'local.sizes_X.d'),
    ].join(''),
  },
  'keys that have to be evaluated, or come twice': {
    [main]: [
      locals('k_X = "x"\ncomputed_X = { a = 10, (local.k_X) = 11 }') + volume('refuse_computed', 'local.computed_X.a'),
      locals('twice_X = { a = 12, a = 13, b = 14 }') + volume('refuse_twice', 'local.twice_X.a'),
      volume('once', 'local.twice_X.b'),
      locals('number_X = { 1 = 15 }') + volume('refuse_number', 'local.number_X["1"]'),
      locals('converted_X = { "1" = 18 }') + volume('refuse_converted', 'local.converted_X[1]'),
      locals('indexed_X = { x = 16 }') + volume('refuse_index', 'local.indexed_X[local.k_X]'),
      locals('list_X = [17]') + volume('refuse_list', 'local.list_X[0]'),
    ].join(''),
  },
  'a map that is also used as a whole': {
    [main]: [
      ...[
        (map: string) => map,
        (map: string) => `merge({}, ${map})`,
        (map: string) => `keys(${map})`,
        (map: string) => `[for v in ${map} : v]`,
        (map: string) => `${map}[*].a`,
      ].map(
        (use, i) =>
          locals(`m${i}_X = { a = ${10 + i} }`) +
          volume(`refuse_${i}`, `local.m${i}_X.a`) +
          `output "o${i}_X" {\n  value = ${use(`local.m${i}_X`)}\n}\n`,
      ),
      locals('other_X = { a = 20, b = 21 }') + volume('other', 'local.other_X.a'),
      'output "other_X" {\n  value = "${local.other_X.b} ${local.other_X["b"]}"\n}\n',
    ].join(''),
  },
  'the last var file replaces the whole map': {
    [main]:
      variable('sizes', 'default = { a = 10, b = 11 }') +
      volume('a', 'var.sizes_X.a') +
      variable('each', 'default = { a = 12, b = 13 }') +
      volume('each', 'each.value', '  for_each = var.each_X\n'),
    [tfvars]: 'sizes_X = { a = 14, b = 15 }\neach_X = { c = 16 }\n',
    [given]: 'sizes_X = {\n  a = 17\n}\n',
  },
  'types of variables that hold maps': {
    [main]: [
      variable('text', 'type = map(string)\ndefault = { a = 10 }') + volume('text', 'var.text_X.a'),
      variable(
        'given',
        'type = map(object({ size = optional(number, 9), type = optional(string) }))\ndefault = { a = { size = 11 }, refuse_null = { size = null }, refuse_none = {} }',
      ),
      volume('given', 'each.value.size', '  for_each = var.given_X\n'),
      variable('null', 'type = map(number)\ndefault = { a = null, b = 12 }'),
      volume('null', 'each.value', '  for_each = var.null_X\n'),
      variable('added', 'type = object({ a = optional(number, 13), b = number })\ndefault = { b = 14 }'),
      locals('sizes_X = { a = 15, b = 16 }') + volume('refuse_a', 'local.sizes_X.a'),
      volume('keep', 'local.sizes_X[each.key]', '  for_each = var.added_X\n'),
    ].join(''),
  },
  'null in a map for a module that does not take it': withModule(
    locals('sizes_X = { refuse_a = null, b = 11 }') +
      call('m', MODULE, 'for_each = local.sizes_X\nsize_X = each.value') +
      call('refuse_default', MODULE),
    sized('default = 10\nnullable = false'),
  ),
  'for_each over a map': {
    [main]: [
      locals('sizes_X = { web = 10, "a.b" = 11, "ü\\"[0]" = 12, keep = 13 }'),
      volume('v', 'each.value', '  for_each = local.sizes_X\n'),
      volume('key', 'local.more_X[each.key]', '  for_each = local.sizes_X\n'),
      locals('more_X = { web = 14, "a.b" = 15, "ü\\"[0]" = 16, keep = 17 }'),
      volume('set', 'local.set_X[each.key].size', '  for_each = toset(["a", "b"])\n'),
      volume('refuse_c', 'local.set_X["c"].size') + volume('keep_c', 'local.set_X.c.size'),
      locals('set_X = { a = { size = 18 }, b = { size = 19 }, c = { size = 20 } }'),
      volume('value', 'local.d_X[each.value].size', '  for_each = toset(["refuse_d"])\n'),
      locals('d_X = { refuse_d = { size = 21 } }'),
      volume('refuse_set', 'each.value', '  for_each = toset(["22"])\n'),
      volume('refuse_key', 'each.key', '  for_each = { 23 = 23 }\n'),
    ].join(''),
  },
  'other blocks that repeat over the same map': {
    [main]: [
      locals('a_X = { x = { size = 10, port = 1 } }') + volume('v', 'each.value.size', '  for_each = local.a_X\n'),
      'resource "terraform_data" "a_X" {\n  for_each = local.a_X\n  input = "${each.key}:${each.value.port}"\n}\n',
      locals('b_X = { x = { size = 11, port = 1 } }') +
        volume('refuse_b', 'each.value.size', '  for_each = local.b_X\n'),
      'resource "terraform_data" "b_X" {\n  for_each = local.b_X\n  input = each.value\n}\n',
      locals('c_X = { x = 12, y = 13 }') + volume('refuse_cx', 'local.c_X.x') + volume('cy', 'local.c_X.y'),
      'resource "terraform_data" "c_X" {\n  for_each = { x = 1 }\n  input = local.c_X[each.key]\n}\n',
      locals('d_X = { x = 14, y = 15 }') + volume('d', 'local.d_X[each.key]', '  for_each = { x = 1 }\n'),
      volume('keep_d', 'local.d_X[each.key]', '  for_each = { y = 1 }\n'),
    ].join(''),
  },
  'an iterator that is called each': {
    [main]: [
      locals('disks_X = { a = 20, b = 21 }') + volume('refuse_b', 'local.disks_X.b'),
      instance(
        'refuse',
        'true ? "m5.xlarge" : null',
        [
          '  for_each = { a = 1 }',
          '  root_block_device {\n    volume_size = local.disks_X[each.key]\n  }',
          '  dynamic "ebs_block_device" {\n    for_each = { b = 1 }\n    iterator = each',
          '    content {\n      device_name = "/dev/sdf"\n      volume_size = local.disks_X[each.key]\n    }',
          '  }\n',
        ].join('\n'),
      ),
    ].join(''),
  },
  'root volumes from a map': {
    [main]:
      locals('servers_X = {\n  a = { type = "m5.xlarge", disk = 10 }\n  keep = { type = "m5.xlarge", disk = 11 }\n}') +
      instance(
        'v',
        'each.value.type',
        '  for_each = local.servers_X\n  root_block_device {\n    volume_size = each.value.disk\n  }\n',
      ),
  },
  'attributes that are added beside a value from a map': {
    [main]: [
      volume('refuse_type', '10', '  for_each = { a = "gp2", b = "gp2" }\n  type = each.value\n'),
      volume('size', 'each.value', '  for_each = { a = 11, b = 12 }\n  type = "gp2"\n'),
    ].join(''),
  },
  'for_each on modules': withModule(
    [
      locals('sizes_X = { a = 10, "b.c" = 11, keep = 12 }\nmore_X = { a = 13, "b.c" = 14, keep = 15 }'),
      call('value', MODULE, 'for_each = local.sizes_X\nsize_X = each.value'),
      call('key', MODULE, 'for_each = local.sizes_X\nsize_X = local.more_X[each.key]'),
      call('object', MODULE, 'for_each = { a = { s = 16 }, b = { s = 17 } }\nsize_X = each.value.s'),
      call('refuse_same', MODULE, 'for_each = { a = 1, keep = 1 }\nsize_X = local.one_X.x') +
        locals('one_X = { x = 18 }'),
    ].join(''),
    sized(),
  ),
  'for_each in a module that is repeated itself': {
    [main]: [
      'locals {\n  apps_X = {\n    a = { disks = { x = 10, keep = 11 } }\n    b = { disks = { x = 12, y = 13 } }\n  }\n}\n',
      call('m', MODULE, 'for_each = local.apps_X\ndisks_X = each.value.disks\nname_X = each.key'),
      call('n', MODULE, 'disks_X = { x = 14 }\nname_X = "a"'),
    ].join(''),
    'modules/m_X/main.tf': [
      variable('disks') + variable('name') + volume('v', 'each.value', '  for_each = var.disks_X\n'),
      locals('own_X = { x = 15, y = 16, keep = 17 }') + volume('refuse_own', 'local.own_X.x', '  count = 2\n'),
      volume('keep', 'local.own_X[each.key]', '  for_each = var.disks_X\n'),
    ].join(''),
  },
  'a whole map or entry for a module': withModule(
    [
      locals('apps_X = { a = { size = 10, port = 1 }, b = { size = 11, port = 2 } }'),
      call('entry', MODULE, 'for_each = local.apps_X\napp_X = each.value'),
      call('built', MODULE, 'app_X = { size = local.size_X, port = 3 }') + locals('size_X = 12'),
    ].join(''),
    `${variable('app') + volume('v', 'var.app_X.size')}output "port_X" {\n  value = var.app_X.port\n}\n`,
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
      variable('sizes', 'default = { big = 10 }') + volume('object', 'var.sizes_X.big'),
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
  'keys that Terraform escapes': withModule(
    [
      volume('v', 'each.value', '  for_each = { "a\\u0008" = 10, "\\\\b\\u000c\\t" = 11 }\n'),
      call('m', MODULE, 'for_each = { p = 12 }\nsize_X = each.value'),
    ].join(''),
    variable('size') + volume('v', 'var.size_X', '  for_each = { "keep\\u000c" = 1, refuse = 1 }\n'),
  ),
  'readers with brackets and dots in their index': {
    [main]: [
      volume('refuse_a', 'each.value', '  for_each = { a = 10, b = 11 }\n'),
      'resource "terraform_data" "a_X" {\n  for_each = { "a[" = 1 }\n  input = aws_ebs_volume.refuse_a_X[replace(each.key, "[", "")].size\n}\n',
      volume('refuse_b', 'each.value', '  for_each = { "a].b" = 12, b = 13 }\n'),
      'resource "terraform_data" "b_X" {\n  input = aws_ebs_volume.refuse_b_X["a].b"].size\n}\n',
      volume('refuse_c', '14', '  for_each = toset(["a].b"])\n'),
      'resource "terraform_data" "c_X" {\n  input = aws_ebs_volume.refuse_c_X["a].b"].size\n}\n',
      volume('d', '15', '  for_each = toset(["a].size"])\n'),
      'resource "terraform_data" "d_X" {\n  input = aws_ebs_volume.d_X["a].size"].type\n}\n',
      instance(
        'refuse_e',
        'true ? "t3.micro" : null',
        '  count = 1\n  root_block_device {\n    volume_size = 16\n  }\n',
      ),
      'resource "terraform_data" "e_X" {\n  input = [for i in aws_instance.refuse_e_X : i["root_block_device"][0].volume_size]\n}\n',
    ].join(''),
  },
  'readers with a longer name or a splat': {
    [main]: [
      volume('refuse_a', 'each.value', '  for_each = { a = 10 }\n'),
      'resource "terraform_data" "a_X" {\n  input = resource.aws_ebs_volume.refuse_a_X["a"].size\n}\n',
      `${volume('b', '11')}resource "terraform_data" "b_X" {\n  input = resource.aws_ebs_volume.b_X.type\n}\n`,
      locals('c_X = { x = { y = 12 } }') + volume('refuse_c', 'local.c_X.x.y'),
      'resource "terraform_data" "c_X" {\n  input = local.c_X.*[0].x.y\n}\n',
    ].join(''),
  },
  'blocks that repeat over other keys': {
    [main]: [
      locals('sizes_X = { a = 10, b = 11 }'),
      volume('a', 'local.sizes_X[each.key]', '  for_each = toset(["a"])\n'),
      volume('keep_b', 'local.sizes_X[each.key]', '  for_each = toset(["b"])\n'),
    ].join(''),
  },
  'attributes that are added': {
    [main]: volume('v', '10', '  type              = "gp2"\n'),
  },
  'module sources that are not plain strings': {
    ...withModule(
      [
        'variable "src_X" {\n  const   = true\n  default = "../modules/m_X"\n}\n',
        `${call('refuse_a', MODULE)}module "keep_b_X" {\n  source = var.src_X\n}\n`,
      ].join(''),
      sized('default = 10'),
    ),
  },
  'module sources that are written in another way': withModule(
    [
      'module "wrapped_X" {\n  source = ("../modules/m_X")\n}\n',
      'module "template_X" {\n  source = "${"../modules/m_X"}"\n}\n',
      'module "backslash_X" {\n  source = "..\\\\modules\\\\m_X"\n}\n',
    ].join(''),
    sized('default = 10'),
  ),
  // Terraform only shows the harm of the next three when it updates resources, as in updates.ts. Here it creates them.
  'attributes that change with the size': {
    [main]: [
      instance('refuse', '"m5.xlarge"') + instance('other', '"m5.xlarge"'),
      'output "a_X" {\n  value = aws_instance.refuse_X.public_ip\n}\n',
      'output "b_X" {\n  value = aws_instance.other_X.private_ip\n}\n',
    ].join(''),
  },
  'data sources that wait for the resource': {
    ...withModule(
      [
        `${volume('refuse_a', '10')}data "aws_arn" "a_X" {\n  arn = aws_ebs_volume.refuse_a_X.arn\n}\n`,
        volume('refuse_b', '11') + call('b', MODULE, 'depends_on = [local.b_X]'),
        locals('b_X = aws_ebs_volume.refuse_b_X.id'),
        `${volume('other', '12')}data "aws_arn" "c_X" {\n  arn = local.c_X\n}\n`,
        locals('c_X = aws_ebs_volume.other_X.arn'),
      ].join(''),
      'data "aws_arn" "m_X" {\n  arn = "arn:aws:s3:::x"\n}\n',
    ),
  },
  'actions that run after an update': {
    [main]: [
      'action "aws_lambda_invoke" "x_X" {\n  config {\n    function_name = "f"\n    payload       = "{}"\n  }\n}\n',
      ...['update', 'create'].map((event) =>
        volume(
          event === 'update' ? 'refuse' : 'other',
          '10',
          `  lifecycle {\n    action_trigger {\n      events  = [after_${event}]\n      actions = [action.aws_lambda_invoke.x_X]\n    }\n  }\n`,
        ),
      ),
    ].join(''),
  },
  'a hash of the edited file': withModule(
    call('m', MODULE),
    `${volume('refuse', '10')}resource "terraform_data" "h_X" {\n  triggers_replace = filesha1("\${path.module}/main.tf")\n}\n`,
  ),
  'hashes of other files': {
    'modules/m_X/app/run.sh': 'true\n',
    ...withModule(
      call('m', MODULE),
      [
        volume('v', '10'),
        'resource "terraform_data" "h_X" {\n  triggers_replace = [filesha1("${path.module}/app/run.sh"), fileset("${path.module}/app", "**")]\n}\n',
      ].join(''),
    ),
  },
  'Windows line endings': withModule(call('m', MODULE), `\uFEFF${sized('default = 10')}`.replaceAll('\n', '\r\n')),
};

/** What a value in a generated configuration looks like. Objects have a `size` and a `spare`, collections two keys. */
type Shape = 'size' | 'sizes' | 'object' | 'objects';

/** Ways to read a volume. Only some of them read its size. */
function readersOf(volume: string, instances: string[] | null): string[] {
  const reads = ['.size', '.snapshot_id'];
  if (!instances) {
    return reads.flatMap((read) => [
      `${volume}${read}`,
      `${volume}[*]${read}`,
      `${volume}.*${read}`,
      `[${volume}][0]${read}`,
    ]);
  }
  const all = instances.some((index) => index.includes('"')) ? `values(${volume})` : volume;
  return reads.flatMap((read) => [
    ...instances.map((index) => `${volume}${index}${read}`),
    `${all}[*]${read}`,
    `${all}.*${read}`,
    `[for x in ${volume} : x${read}]`,
    `[for k, x in ${volume} : x["${read.slice(1)}"]]`,
  ]);
}

const TYPES: Record<Shape, string[]> = {
  size: ['number', 'string'],
  sizes: ['map(number)', 'map(string)', 'map(any)'],
  object: ['object({ size = number, spare = number })', 'object({ size = number, spare = optional(string) })', 'any'],
  objects: ['map(object({ size = number, spare = optional(number, 9) }))', 'map(any)', 'any'],
};

/** Keys as they are written between quotes. `e\u0301` is what Terraform and we turn into one character. */
const ODD_KEYS = [
  ...['b.c', 'b.size', 'x[0]', 'a].size', '[*]', '\\"]', '\\\\', '$${x}', '%%{x}', '$$', '\\u0008\\u000c', '\\n\\t'],
  ...['é', 'e\u0301', '\\U0001f600', '<&>', '1', '', 'each.key', '\\u00ad'],
];

/**
 * Modules that call each other, with sizes that travel through variables, locals, maps and `for_each`. Every literal is
 * different.
 */
export const generated: fc.Arbitrary<Files> = fc.gen().map((g) => {
  const pick = <T>(...options: T[]): T => g(fc.constantFrom<T[]>, ...options);
  const upTo = (max: number) => g(fc.nat, { max });
  const chance = (percent: number) => upTo(99) >= 100 - percent;
  const files: Files = {};
  let last = 10;
  const literal = () => (chance(20) ? `"${++last}"` : `${++last}`);
  const keep = () => (chance(8) ? 'keep' : 'v');
  const keys = ['a', chance(15) ? 'keep' : chance(40) ? 'b.c' : pick(...ODD_KEYS)];
  const shape = (): Shape => pick('size', 'size', 'sizes', 'object', 'objects');

  const depth = pick(0, 1, 1, 2);
  const callable: { dir: string; variables: { name: string; shape: Shape; optional: boolean }[] }[] = [];
  for (let level = depth; level >= 0; level--) {
    const isRoot = level === 0;
    /** Everything that can be named, and what `each` is in the block that is being written. */
    const names: { shape: Shape; name: string }[] = [];
    let each: { shape: Shape | null } | null = null;

    const known = (wanted: Shape): string[] => {
      const all = each?.shape ? [...names, { shape: each.shape, name: 'each.value' }] : names;
      const index = () => (each && chance(60) ? '[each.key]' : `["${pick(...keys)}"]`);
      return all.flatMap(({ shape: held, name }) => {
        if (held === wanted) return [name];
        if (held === 'sizes' && wanted === 'size') return [name + index()];
        if (held === 'object' && wanted === 'size') return [`${name}.${chance(85) ? 'size' : 'spare'}`];
        if (held === 'objects' && wanted === 'object') return [name + index()];
        if (held === 'objects' && wanted === 'size') return [`${name}${index()}${pick('.size', '["size"]')}`];
        return [];
      });
    };
    /** `write` makes the parts of a new map or object. */
    const fresh = (wanted: Shape, write: (part: Shape) => string): string => {
      if (wanted === 'size') return literal();
      if (wanted === 'object') return `{ size = ${write('size')}, spare = ${write('size')} }`;
      const part = wanted === 'sizes' ? 'size' : 'object';
      return `{\n${keys.map((key) => `"${key}" = ${write(part)}\n`).join('')}}`;
    };
    const constant = (wanted: Shape): string => fresh(wanted, constant);
    const value = (wanted: Shape = 'size'): string => {
      if (wanted === 'size' && chance(4)) return 'null';
      const options = known(wanted);
      if (options.length === 0 || chance(20)) {
        return fresh(wanted, (part) => (chance(50) ? value(part) : constant(part)));
      }
      // What the block or module was given for itself, or there would be few cases where it matters.
      const own = options.filter((option) => option.includes('each.') || (!isRoot && option.startsWith('var.')));
      const name = pick(...(own.length > 0 && chance(75) ? own : options));
      if (wanted === 'size' && chance(4)) return pick(`tonumber(${name})`, `true ? ${name} : null`);
      return chance(15) ? pick(`(${name})`, `"\${${name}}"`) : name;
    };

    /** Resources of this module, each with what reads all or one of its instances. */
    const written: string[] = [];
    let text = '';
    const variables = Array.from({ length: isRoot ? upTo(3) : pick(0, 1, 1, 2) }, (_, i) => {
      const name = `s${i}`;
      const held = isRoot ? shape() : pick<Shape>('size', 'object', shape());
      const nullable = held === 'size' && !chance(25);
      const optional = !nullable || chance(70);
      const settings = [
        ...(optional ? [`default = ${nullable && chance(10) ? 'null' : constant(held)}`] : []),
        ...(nullable || chance(50) ? [] : ['nullable = false']),
        ...(chance(40) ? [`type = ${pick(...TYPES[held])}`] : []),
      ];
      text += variable(name, settings.join('\n'));
      const assigned = isRoot ? VAR_FILES.filter(() => chance(25)) : [];
      if (isRoot && !optional && assigned.length === 0) assigned.push(pick(...VAR_FILES));
      for (const file of assigned) {
        const given = held === 'size' && chance(10) ? 'null' : constant(held);
        files[file] = `${files[file] ?? ''}${name}_X = ${given}\n`;
      }
      return { name, shape: held, optional };
    });
    names.push(...variables.map(({ name, shape: held }) => ({ shape: held, name: `var.${name}_X` })));
    for (let i = upTo(3); i > 0; i--) {
      const held = shape();
      text += locals(`l${i}_X = ${value(held)}`);
      names.push({ shape: held, name: `local.l${i}_X` });
    }
    /** Writes a block that is repeated with this chance. `element` is what it can use `each.value` for. */
    const repeated = (
      percent: number,
      element: Shape,
      write: (meta: string, instances: string[] | null) => string,
    ): string => {
      const kind = upTo(99);
      let meta = '';
      let instances: string[] | null = null;
      if (kind < 8) {
        meta = '  count = 2\n';
        instances = ['[1]', '.0'];
      } else if (kind < 8 + percent) {
        const over = pick<Shape | null>(element === 'size' ? 'sizes' : 'objects', 'objects', null);
        const set = pick(keys, keys.slice(0, 1), keys.slice(1)).map((key) => `"${key}"`);
        meta = `  for_each = ${over ? value(over) : `toset([${set.join(', ')}])`}\n`;
        instances = (over ? keys.map((key) => `"${key}"`) : set).map((key) => `[${key}]`);
        each = { shape: over === 'sizes' ? 'size' : over && 'object' };
      }
      const block = write(meta, instances);
      each = null;
      return block;
    };
    for (let i = upTo(2); i >= 0; i--) {
      text += repeated(32, 'size', (meta, instances) => {
        const name = `${keep()}${i}`;
        written.push(...readersOf(`${pick('', '', 'resource.')}aws_ebs_volume.${name}_X`, instances));
        return volume(name, value(), meta);
      });
    }
    if (chance(12)) text += `resource "terraform_data" "size_X" {\n  input = ${pick(...written)}\n}\n`;
    const maps = names.filter(({ shape: held }) => held === 'sizes' || held === 'objects');
    if (maps.length > 0 && chance(15)) {
      const { name, shape: held } = pick(...maps);
      const step = `["${pick(...keys)}"]${held === 'objects' ? '.size' : ''}`;
      const splat = pick(`${name}[*]${step}`, `${name}.*[0]${step}`, `[${name}][0]${step}`, `(${name})${step}`);
      text += `resource "terraform_data" "splat_X" {\n  input = ${splat}\n}\n`;
    }
    if (names.length > 0 && chance(8)) {
      text += `resource "terraform_data" "reader_X" {\n  input = ${pick(...names).name}\n}\n`;
    }
    if (chance(10)) {
      const reader = (meta: string) => `resource "terraform_data" "each_X" {\n${meta}  input = ${value()}\n}\n`;
      text += repeated(50, 'object', reader);
    }
    for (const [i, { dir, variables: wanted }] of callable.entries()) {
      for (let n = pick(0, 1, 1, 2); n > 0; n--) {
        const element = wanted.find(({ shape: held }) => held === 'size' || held === 'object')?.shape ?? 'size';
        text += repeated(60, element, (meta) => {
          const passed = wanted.filter(({ optional }) => !optional || chance(80));
          const values = passed.map(({ name, shape: held }) => `${name}_X = ${value(held)}\n`).join('');
          return call(`${keep()}${i}${n}`, `../${isRoot ? 'modules/' : ''}${dir}`, meta + values);
        });
      }
    }
    const dir = `m${level}_X`;
    files[isRoot ? main : `modules/${dir}/main.tf`] = text;
    callable.push({ dir, variables });
  }
  return files;
});

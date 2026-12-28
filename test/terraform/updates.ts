// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import {
  call,
  type Files,
  instance,
  locals,
  MODULE,
  main,
  sized,
  variable,
  volume,
  withModule,
} from './configurations.js';

/**
 * Configurations whose resources exist already, to see what an edit does to them. They are written like those in
 * configurations.ts. Everything here is edited, apart from what is called `keep`.
 */
const database = (name: string, type: string, extra = '') =>
  `resource "aws_db_instance" "${name}_X" {\n  instance_class = ${type}\n${extra}}\n`;
const output = (name: string, value: string) => `output "${name}_X" {\n  value = ${value}\n}\n`;
const data = (name: string, arn: string, extra = '') => `data "aws_arn" "${name}_X" {\n  arn = ${arn}\n${extra}}\n`;
const lifecycle = (body: string) => `  lifecycle {\n    ${body}\n  }\n`;
const root = (body: string) => `  root_block_device {\n${body}\n  }\n`;
const condition = (value: string) => `postcondition {\n condition = ${value}\n error_message = "no"\n }`;
const action = (event: string) =>
  `action_trigger {\n events = [${event}]\n actions = [action.aws_lambda_invoke.a_X]\n }`;
const ACTION = 'action "aws_lambda_invoke" "a_X" {\n  config {\n    function_name = "f"\n    payload = "{}"\n  }\n}\n';
/** The second module is `modules/n_X`. */
const withModules = (text: string, m: string, n: string): Files => ({
  ...withModule(text, m),
  'modules/n_X/main.tf': n,
});
const BIG = '"m5.xlarge"';
const FIXED = '"arn:aws:s3:::x"';
const GP2 = '  type = "gp2"\n';
const GP3 = '  type = "gp3"\n  iops = 6000\n  throughput = 300\n';

export const edited: Record<string, Files> = {
  'every kind of change': {
    [main]: [
      instance('type', BIG),
      database('class', '"db.m5.xlarge"'),
      volume('migrated', '10', GP2),
      volume('provisioned', '11', GP3),
      instance('root', BIG, root('volume_type = "gp2"\nvolume_size = 12')),
      instance('root_gp3', '"t3.micro"', root('volume_type = "gp3"\nvolume_size = 13\niops = 6000\nthroughput = 300')),
    ].join(''),
  },
  'every kind of change, from maps': {
    [main]: [
      'locals {\n  all_X = {\n',
      '    a = { type = "m5.xlarge", class = "db.m5.xlarge", iops = 6000, throughput = 300 }\n',
      '    keep = { type = "m5.xlarge", class = "db.m5.xlarge", iops = 6000, throughput = 300 }\n  }\n}\n',
      instance('type', 'each.value.type', '  for_each = local.all_X\n'),
      database('class', 'local.all_X[each.key].class', '  for_each = local.all_X\n'),
      volume(
        'provisioned',
        '10',
        '  for_each = local.all_X\n  type = "gp3"\n  iops = each.value.iops\n  throughput = each.value.throughput\n',
      ),
    ].join(''),
  },
  'every kind of change, in modules': withModule(
    [
      call('a', MODULE, `for_each = { x = ${BIG}, keep = ${BIG} }\ntype_X = each.value`),
      call('b', MODULE, `type_X = ${BIG}`),
    ].join(''),
    variable('type') + instance('type', 'var.type_X'),
  ),
  'volumes in a module that is used twice': withModule(
    call('a', MODULE) + call('b', MODULE),
    volume('migrated', '10', GP2) +
      volume('provisioned', '11', GP3) +
      instance('root', '"t3.micro"', root('volume_type = "gp2"\nvolume_size = 12')),
  ),
  'readers of something else': {
    [main]: [
      volume('v', '10') + output('v', '[aws_ebs_volume.v_X.arn, aws_ebs_volume.v_X.id]'),
      instance('i', BIG) + output('i', '[aws_instance.i_X.id, aws_instance.i_X.private_ip]'),
      database('d', '"db.m5.xlarge"') + output('d', 'aws_db_instance.d_X.endpoint'),
      'resource "terraform_data" "after_X" {\n  triggers_replace = aws_ebs_volume.v_X.id\n  depends_on = [aws_instance.i_X]\n}\n',
      locals('arn_X = aws_ebs_volume.v_X.arn') + data('d', 'local.arn_X') + output('data', 'data.aws_arn.d_X.id'),
    ].join(''),
  },
  'triggers and data sources that do not wait': withModules(
    [
      volume('v', '10') + call('m', MODULE, 'id_X = aws_ebs_volume.v_X.arn'),
      `resource "terraform_data" "a_X" {\n${lifecycle('replace_triggered_by = [aws_ebs_volume.v_X.arn]')}}\n`,
      data('output', 'module.m_X.id_X') + data('other', FIXED, '  depends_on = [local.one_X]\n'),
      `${locals('one_X = module.m_X.one_X')}module "n_X" {\n  source = "../modules/n_X"\n  depends_on = [local.one_X]\n}\n`,
    ].join(''),
    variable('id') + output('id', 'var.id_X') + output('one', '1'),
    data('n', FIXED),
  ),
  'files that are not edited': {
    ...withModule(
      call('m', MODULE),
      'resource "terraform_data" "h" {\n  triggers_replace = [filesha1("${path.module}/main.tf"), join(",", fileset(path.module, "app/*"))]\n}\n',
    ),
    'modules/m_X/size.tf': volume('v', '10').replace('_X', ''),
    'modules/m_X/app/run.sh': 'true\n',
  },
  'lifecycle rules that do not matter': {
    [main]: [
      ACTION + volume('created', '10', lifecycle(action('after_create'))),
      volume('tags', '11', lifecycle('ignore_changes = [tags]')),
      instance('disk', '"t3.micro"', root('volume_size = 12') + lifecycle('ignore_changes = [instance_type]')),
      volume('condition', '13', lifecycle(condition('self.arn != ""'))),
    ].join(''),
  },
};

export interface Forced {
  files: Files;
  /** What the refusal says. */
  refusal: RegExp;
  /** What Terraform would do besides the update that the edit is meant for. */
  others: string[];
}

/** Forced on configurations that Terratrim refuses, as text and without any of our code. */
export function force(files: ReadonlyMap<string, string>): Map<string, string> {
  const edit = (text: string) =>
    text
      .replaceAll(BIG, '"m5.large"')
      .replace(/\b10\b/g, '1010')
      .replace('"gp2"', '"gp3"\n  iops = 3000\n  throughput = 125');
  return new Map([...files].map(([path, text]) => [path, edit(text)]));
}

const VOLUME = 'aws_ebs_volume.refuse_X';
const INSTANCE = 'aws_instance.refuse_X';
const inRoot = (refusal: RegExp, others: string[], ...text: string[]): Forced => ({
  files: { [main]: text.join('') },
  refusal,
  others,
});

// Missing here is `cpu_options`, which only changes after the apply, and so in no plan of this edit.
const readers: Record<string, Forced> = {
  'a reader of the size': inRoot(/also read/, ['output a_X'], volume('refuse', '10'), output('a', `${VOLUME}.size`)),
  'a reader of the added iops': inRoot(
    /\.iops is also read/,
    ['output a_X'],
    volume('refuse', '11', GP2),
    output('a', `${VOLUME}.iops`),
  ),
  'a reader of the root volume': inRoot(
    /root_block_device is also read/,
    ['output a_X'],
    instance('refuse', '"t3.micro"', root('volume_size = 10')),
    output('a', `${INSTANCE}.root_block_device[0].volume_size`),
  ),
  'a reader of the whole resource': inRoot(
    /used as a whole/,
    ['output a_X'],
    volume('refuse', '10'),
    output('a', `jsonencode(${VOLUME})`),
  ),
  ...Object.fromEntries(
    ['public_ip', 'public_dns'].map((name) => [
      `a reader of ${name}`,
      inRoot(
        /changes with instance_type/,
        ['replace terraform_data.a_X'],
        instance('refuse', BIG),
        `resource "terraform_data" "a_X" {\n  triggers_replace = ${INSTANCE}.${name}\n}\n`,
      ),
    ]),
  ),
  ...Object.fromEntries(
    [VOLUME, `${VOLUME}.size`].map((trigger) => [
      `replace_triggered_by ${trigger}`,
      inRoot(
        /as a whole|also read/,
        ['replace terraform_data.a_X'],
        volume('refuse', '10'),
        `resource "terraform_data" "a_X" {\n${lifecycle(`replace_triggered_by = [${trigger}]`)}}\n`,
      ),
    ]),
  ),
  'a postcondition on the size': inRoot(
    /also read/,
    [`condition of ${VOLUME}`],
    volume('refuse', '10', lifecycle(condition('self.size < 100'))),
  ),
  ...Object.fromEntries(
    ['before_update', 'after_update'].map((event) => [
      `an action ${event}`,
      inRoot(
        /would run the actions/,
        ['run action.aws_lambda_invoke.a_X'],
        ACTION,
        volume('refuse', '10', lifecycle(action(event))),
      ),
    ]),
  ),
};

const WAITS = /would not know it before the apply/;
/** Reads a data source, and replaces a resource when nothing is known about it. */
const used = `resource "terraform_data" "a_X" {\n  triggers_replace = data.aws_arn.a_X.account\n}\n`;
/** Another provider. What it is given does not show in its resources. */
const provider = (token: string) => `provider "aws" {
  alias                       = "p_X"
  region                      = "us-east-1"
  access_key                  = "fake"
  secret_key                  = "fake"
  token                       = ${token}
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
}
`;
const waiting = (...text: string[]) =>
  inRoot(WAITS, ['read data.aws_arn.a_X', 'replace terraform_data.a_X'], ...text, used);
const waitingModule = (body: string, module: string, others: string[]): Forced => ({
  files: withModule(volume('refuse', '10') + body, module),
  refusal: WAITS,
  others,
});

const dataSources: Record<string, Forced> = {
  'a data source that refers to the resource': waiting(volume('refuse', '10'), data('a', `${VOLUME}.arn`)),
  'a data source that depends on the resource': waiting(
    volume('refuse', '10'),
    data('a', FIXED, `  depends_on = [${VOLUME}]\n`),
  ),
  'a data source that depends on a local': waiting(
    volume('refuse', '10') + locals(`a_X = ${VOLUME}.id`),
    data('a', FIXED, '  depends_on = [local.a_X]\n'),
  ),
  'a data source with a condition': waiting(
    volume('refuse', '10') + locals(`a_X = ${VOLUME}.arn`),
    data('a', 'local.a_X', lifecycle(condition('self.id != ""'))),
  ),
  'a data source in a module that depends on the resource': waitingModule(
    call('m', MODULE, `depends_on = [${VOLUME}]`),
    data('a', FIXED) + used,
    ['read module.m_X.data.aws_arn.a_X', 'replace module.m_X.terraform_data.a_X'],
  ),
  'a data source in a module that depends on a local': waitingModule(
    locals(`a_X = ${VOLUME}.id`) + call('m', MODULE, 'depends_on = [local.a_X]'),
    data('a', FIXED),
    ['read module.m_X.data.aws_arn.a_X'],
  ),
  'a data source two modules down': {
    files: withModules(
      volume('refuse', '10') + call('m', MODULE, `depends_on = [${VOLUME}]`),
      call('n', '../n_X'),
      data('a', FIXED),
    ),
    refusal: WAITS,
    others: ['read module.m_X.module.n_X.data.aws_arn.a_X'],
  },
  'a data source behind a module that only passes the resource on': {
    files: withModules(
      volume('refuse', '10') +
        call('m', MODULE, `id_X = ${VOLUME}.id`) +
        call('n', '../modules/n_X', 'depends_on = [module.m_X]'),
      variable('id') + output('id', 'var.id_X'),
      data('a', FIXED),
    ),
    refusal: WAITS,
    others: ['read module.n_X.data.aws_arn.a_X'],
  },
  'a data source that depends on a module whose provider refers to the resource': {
    files: withModule(
      [
        volume('refuse', '10') + provider(`${VOLUME}.id`) + call('m', MODULE, 'providers = { aws = aws.p_X }'),
        data('a', FIXED, '  depends_on = [module.m_X]\n') + used,
      ].join(''),
      volume('keep', '5'),
    ),
    refusal: WAITS,
    others: ['read data.aws_arn.a_X', 'replace terraform_data.a_X'],
  },
  'a data source with a condition whose provider refers to the resource': waiting(
    volume('refuse', '10') + provider(`${VOLUME}.id`),
    data('a', FIXED, `  provider = aws.p_X\n${lifecycle(condition('self.id != ""'))}`),
  ),
  'a data source that depends on the module of the resource': {
    files: withModule(
      call('m', MODULE) + data('a', FIXED, '  depends_on = [module.m_X]\n') + used,
      volume('refuse', '10'),
    ),
    refusal: WAITS,
    others: ['read data.aws_arn.a_X', 'replace terraform_data.a_X'],
  },
};
const PATH = '${path.module}/size.tf';
/**
 * A module that reads the file with the size. Nothing in it has a number: that is another one after the edit, so the file
 * would differ in any case.
 */
const inFile = (value: string, more = ''): Forced => ({
  files: {
    ...withModule(call('m', MODULE), `${more}resource "terraform_data" "a" {\n  input = ${value}\n}\n`),
    'modules/m_X/size.tf': volume('refuse', '10').replace('_X', ''),
  },
  refusal: /as a file/,
  others: ['update module.m_X.terraform_data.a'],
});
const hashes = ['md5', 'sha1', 'sha256', 'sha512'].flatMap((hash) => [
  `file${hash}`,
  ...(hash === 'md5' || hash === 'sha1' ? [] : [`filebase64${hash}`]),
]);

const fileReads: Record<string, Forced> = {
  ...Object.fromEntries(
    ['file', 'filebase64', ...hashes].map((name) => [`${name} of the edited file`, inFile(`${name}("${PATH}")`)]),
  ),
  'templatefile of the edited file': inFile(`templatefile("${PATH}", {})`),
  'every file that fileset finds': inFile(
    'join(",", [for f in fileset(path.module, "**") : filesha1("${path.module}/${f}")])',
  ),
  'an archive of the edited file': inFile(
    'data.archive_file.a.output_sha256',
    `data "archive_file" "a" {\n  type = "zip"\n  source_file = "${PATH}"\n  output_path = "\${path.module}.zip"\n}\n`,
  ),
  'an archive of the directory': inFile(
    'data.archive_file.a.output_sha256',
    'data "archive_file" "a" {\n  type = "zip"\n  source_dir = path.module\n  output_path = "${path.module}.zip"\n}\n',
  ),
  'the edited file as a data source': inFile(
    'data.local_file.a.content',
    `data "local_file" "a" {\n  filename = "${PATH}"\n}\n`,
  ),
};

const twice = (source: string, more = ''): Forced => ({
  files: withModule(`${more + call('m', MODULE)}module "keep_X" {\n  source = ${source}\n}\n`, sized('default = 10')),
  refusal: /shared with module\.keep_X|not plain text/,
  others: ['update module.keep_X.aws_ebs_volume.v_X'],
});

const shared: Record<string, Forced> = {
  'a module that is called twice': twice(`"${MODULE}"`),
  'a module source in brackets': twice(`("${MODULE}")`),
  'a module source in a template': twice(`"\${"${MODULE}"}"`),
  'a module source with backslashes': twice('"..\\\\modules\\\\m_X"'),
  'a module source from a variable': twice(
    'var.src_X',
    `variable "src_X" {\n  const = true\n  default = "${MODULE}"\n}\n`,
  ),
  'a value that is shared': inRoot(
    /shared with aws_ebs_volume\.keep_X/,
    ['update aws_ebs_volume.keep_X'],
    locals('size_X = 10') + volume('refuse', 'local.size_X') + volume('keep', 'local.size_X'),
  ),
};

/** Refused because the edit does more than its pull request would say. */
export const harmful: Record<string, Forced> = { ...readers, ...dataSources, ...fileReads, ...shared };

/** Refused because the edit does nothing at all. */
export const ignored: Record<string, Files> = {
  'ignore_changes of the size': {
    [main]: volume('refuse', '10', lifecycle('ignore_changes = [size]')),
  },
  'ignore_changes of everything': {
    [main]: volume('refuse', '10', lifecycle('ignore_changes = all')),
  },
  'ignore_changes of the root volume': {
    [main]: ['root_block_device', 'root_block_device[0].volume_size']
      .map((name, i) =>
        instance(`refuse_${i}`, '"t3.micro"', root('volume_size = 10') + lifecycle(`ignore_changes = [${name}]`)),
      )
      .join(''),
  },
};

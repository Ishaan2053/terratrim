// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import { describe, expect, it } from 'vitest';
import { big, codes, resource, run, small, variable, web } from './planning.js';

const call = (source: string, body = '') => `module "a" {\n  source = "${source}"\n${body}}\n`;
const a = 'module.a.aws_instance.web';

describe('another root that reaches the edited module', () => {
  const layered = {
    'prod/main.tf': call('../modules/app'),
    'modules/app/main.tf': call('../web'),
    'modules/web/main.tf': web(big),
  };
  const options = { change: [`module.a.${a}`], rootDir: 'prod' };

  it('is noticed through a module in between', () => {
    expect(run(layered, options).plans).toHaveLength(1);
    const out = run({ ...layered, 'staging/main.tf': call('../modules/app') }, options);
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toContain('staging');
  });

  it('is noticed through a module that only it uses, and through one that calls itself', () => {
    const files = { 'other/main.tf': call('../web2'), 'web2/main.tf': `${call('../modules/web')}` };
    expect(codes(run({ ...layered, ...files }, options))).toEqual(['shared-source']);
    const loop = `${call('../modules/web')}module "me" {\n  source = "../web2"\n}\n`;
    expect(codes(run({ ...layered, 'web2/main.tf': loop }, options))).toEqual(['shared-source']);
  });

  describe('through a source that is not plain text', () => {
    const files = { 'prod/main.tf': call('../web'), 'web/main.tf': web(big) };
    const plan = (more: Record<string, string>) => run({ ...files, ...more }, { change: [a], rootDir: 'prod' });
    const staging = (source: string) => `module "b" {\n  source = ${source}\n}\n`;

    it.each(['("../web")', '"${"../web"}"', '"..\\\\web"', 'var.src', '"../${var.name}"', 'var.x ? "../web" : "../n"'])(
      'refuses %s',
      (source) => {
        const out = plan({ 'staging/main.tf': staging(source) });
        expect(codes(out)).toEqual(['shared-source']);
        expect(out.refusals[0]?.detail).toContain('staging');
        expect(codes(plan({ 'staging/main.tofu': staging(source) }))).toEqual(['shared-source']);
        expect(codes(plan({ 'staging/main.tf': `${staging(source)}resource {{{` }))).toEqual(['shared-source']);
      },
    );

    it('does not matter for the root module itself, or for other sources', () => {
      expect(run({ 'main.tf': web(big) + staging('var.src') }).refusals).toEqual([]);
      const bucket = 'resource "aws_s3_object" "o" {\n  source = var.src\n}\n';
      expect(plan({ 'staging/main.tf': bucket, 'staging/main.tofu': bucket }).refusals).toEqual([]);
    });
  });

  describe('from Terragrunt or Terraform Stacks', () => {
    const files = { 'prod/main.tf': call('../modules/web'), 'modules/web/main.tf': web(big) };
    const plan = (path: string, text: string) => run({ ...files, [path]: text }, { change: [a], rootDir: 'prod' });

    it.each([
      ['live/terragrunt.hcl', 'terraform {\n  source = "../modules//web"\n}\n'],
      ['live/terragrunt.hcl', 'terraform {\n  source = "${get_repo_root()}/modules/web"\n}\n'],
      ['prod/terragrunt.hcl', 'terraform {\n  source = "../modules/web"\n}\n'],
      ['live/x.tfstack.hcl', 'component "web" {\n  source = "../modules/web"\n}\n'],
      ['live/x.tfcomponent.hcl', 'component "web" {\n  source = "../modules/web"\n}\n'],
    ])('refuses %s', (path, text) => {
      const out = plan(path, text);
      expect(codes(out)).toEqual(['shared-source']);
      expect(out.refusals[0]?.detail).toContain(path);
    });

    it.each([
      ['live/terragrunt.hcl', 'terraform {\n  source = "../modules/db"\n}\ninputs = {\n  source = var.x\n}\n'],
      ['modules/web/web.tftest.hcl', 'run "a" {\n  module {\n    source = "../web"\n  }\n}\n'],
      ['live/.terragrunt-cache/x/main.tf', call('../../../modules/web')],
      ['image.pkr.hcl', 'source "amazon-ebs" "x" {\n  source_ami = var.ami\n}\n'],
    ])('allows %s', (path, text) => {
      expect(plan(path, text).refusals).toEqual([]);
    });

    it('still counts the module as a root that may read a var file', () => {
      const root = variable() + web('var.size');
      const sources = {
        'app/main.tf': root,
        'batch/main.tf': root,
        'common.tfvars': `size = ${big}\n`,
        'live/terragrunt.hcl': 'terraform {\n  source = "../batch"\n}\n',
      };
      expect(codes(run(sources, { rootDir: 'app', varFiles: ['common.tfvars'] }))).toEqual(['shared-source']);
    });
  });

  describe("by the repository's own URL", () => {
    const files = { 'prod/main.tf': call('../m'), 'm/main.tf': web(big) };
    const repository = { name: 'acme/infra', baseBranch: 'main' };
    const plan = (source: string, known = true) =>
      run(
        { ...files, 'staging/main.tf': call(source) },
        { change: [a], rootDir: 'prod', details: known ? { repository } : {} },
      );

    it.each([
      'git::https://github.com/acme/infra.git//m',
      'git::https://github.com/acme/infra.git//m?ref=main',
      'git::ssh://git@github.com/Acme/Infra.git//m?depth=1',
      'git@github.com:acme/infra.git//m',
      'github.com/acme/infra//m',
      ...['', 'HEAD', 'refs/heads/main', 'heads/main', 'origin/main'].map(
        (ref) => `github.com/acme/infra//m?ref=${ref}`,
      ),
      'https://github.com/acme/infra/archive/refs/heads/main.zip//infra-main/m',
      'https://github.com/acme/infra/archive/main.tar.gz//infra-main/m?x=1',
    ])('refuses %s', (source) => {
      const out = plan(source);
      expect(codes(out)).toEqual(['shared-source']);
      expect(out.refusals[0]?.detail).toContain('staging');
    });

    it.each([
      'git::https://github.com/acme/infra.git//m?ref=v1.2.0',
      'git::https://github.com/acme/other.git//m',
      'github.com/acme/infra//m?ref=origin/next',
      'https://github.com/acme/infra/archive/refs/tags/v1.zip//infra-1/m',
      'github.com/acme/infra//other',
      'acme/infra/aws//m',
    ])('is not confused by %s', (source) => {
      const out = plan(source);
      expect(out.refusals).toEqual([]);
      expect(out.plans[0]?.recommendations[0]?.caveats).toEqual([]);
    });

    it('also reaches a second call from our own root', () => {
      const own = `${call('../m')}module "b" {\n  source = "github.com/acme/infra//m"\n}\n`;
      const out = run({ ...files, 'prod/main.tf': own }, { change: [a], rootDir: 'prod', details: { repository } });
      expect(codes(out)).toEqual(['shared-source']);
    });

    it('is only a caveat when nobody knows which repository this is', () => {
      const out = plan('github.com/acme/infra//m', false);
      expect(out.refusals).toEqual([]);
      expect(out.plans[0]?.recommendations[0]?.caveats).toEqual([expect.stringMatching(/staging.*acme\/infra/)]);
    });

    it.each(['0.25.0', 'v1.2.0-rc1', 'tags/0.25.0', '0123456789abcdef0123456789abcdef01234567'])(
      'is no caveat at the fixed version %s',
      (ref) => {
        const out = plan(`github.com/acme/infra//m?ref=${ref}`, false);
        expect(out.plans[0]?.recommendations[0]?.caveats).toEqual([]);
      },
    );

    it('is no caveat where a module would have to call itself', () => {
      const label = 'module "label" {\n  source = "git::https://github.com/cloudposse/terraform-null-label.git"\n}\n';
      const caveats = (sources: Record<string, string>, change = 'aws_instance.web') =>
        run(sources, { change: [change] }).plans[0]?.recommendations[0]?.caveats;
      expect(caveats({ 'main.tf': label + web(big) })).toEqual([]);
      expect(caveats({ 'main.tf': call('./m') + web(big), 'm/main.tf': label })).toEqual([]);
      expect(caveats({ 'main.tf': call('./m') + label, 'm/main.tf': web(big) }, a)).toEqual([]);
      expect(caveats({ 'main.tf': web(big), 'other/main.tf': label })).toHaveLength(1);
    });
  });
});

describe('a var file outside the root directory', () => {
  const root = variable() + web('var.size');
  const files = {
    'app/main.tf': `${root}module "x" {\n  source = "../lib"\n  size = "c5.large"\n}\n`,
    'lib/main.tf': `${variable()}output "o" {\n  value = 1\n}\n`,
    'common.tfvars': `size = ${big}\n`,
  };
  const options = { rootDir: 'app', varFiles: ['common.tfvars'] };

  it('is refused when another root declares the variable', () => {
    expect(run(files, options).plans).toHaveLength(1);
    const out = run({ ...files, 'batch/main.tf': root }, options);
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toContain('batch');
    expect(codes(run({ ...files, 'batch/main.tf': `${root}resource {{{` }, options))).toEqual(['shared-source']);
    const json = { 'batch/main.tf.json': '{"variable": {"other": {}, "size": {}}}' };
    expect(codes(run({ ...files, ...json }, options))).toEqual(['shared-source']);
  });

  it('is not refused for modules, for other variables or for a file of our own', () => {
    const others = {
      'batch/main.tf': `${variable('1', 'other')}${call('../queue')}`,
      'queue/main.tf': root,
      'broken/main.tf': 'resource {{{',
    };
    expect(run({ ...files, ...others }, options).refusals).toEqual([]);
    const own = { 'app/main.tf': root, 'app/envs/prod.tfvars': `size = ${big}\n`, 'batch/main.tf': root };
    expect(run(own, { rootDir: 'app', varFiles: ['envs/prod.tfvars'] }).refusals).toEqual([]);
  });
});

it('warns about a root below ours that may load the same var file', () => {
  const root = variable() + web('var.size');
  const plan = (files: Record<string, string>, varFiles: string[]) =>
    run({ 'main.tf': root, 'staging/main.tf': root, ...files }, { varFiles }).plans[0]?.recommendations[0]?.caveats;
  const size = `size = ${big}\n`;
  expect(plan({ 'common.tfvars': size }, ['common.tfvars'])).toEqual([
    'staging also declares var.size. If it is deployed with common.tfvars, this edit reaches it too.',
  ]);
  expect(plan({ 'terraform.tfvars': size }, [])).toEqual([]);
  expect(plan({ 'common.tfvars': size, 'staging/main.tf': web(small) }, ['common.tfvars'])).toEqual([]);
});

describe('one root deployed once per environment', () => {
  const files = {
    'main.tf': `${variable('1', 'nodes')}${web(big)}`,
    'envs/prod.tfvars': 'nodes = 3\n',
    'envs/staging.tfvars': 'nodes = 1\n',
    'envs/dev.tfvars.json': '{"nodes": 1}',
  };
  const caveats = (more: Record<string, string> = {}, varFiles = ['envs/prod.tfvars']) =>
    run({ ...files, ...more }, { varFiles }).plans[0]?.recommendations[0]?.caveats;

  it('names the var files it was not told about', () => {
    expect(caveats()).toEqual([expect.stringMatching(/envs\/dev\.tfvars\.json, envs\/staging\.tfvars/)]);
  });

  it('says nothing when there is nothing to know', () => {
    expect(caveats({}, ['envs/prod.tfvars', 'envs/staging.tfvars', 'envs/dev.tfvars.json'])).toEqual([]);
    const unrelated = {
      'envs/staging.tfvars': 'other = 1\n',
      'envs/dev.tfvars.json': '{}',
      'terraform.tfvars': 'nodes = 1\n',
      'batch/main.tf': variable('1', 'nodes'),
      'batch/prod.tfvars': 'nodes = 1\n',
    };
    expect(caveats(unrelated)).toEqual([]);
  });

  it('says nothing when the edit is in the var file itself', () => {
    const out = run(
      { ...files, 'main.tf': variable() + web('var.size'), 'envs/prod.tfvars': `size = ${big}\n` },
      { varFiles: ['envs/prod.tfvars'] },
    );
    expect(out.plans[0]?.recommendations[0]?.caveats).toEqual([]);
  });

  describe('with the size in a var file that every environment loads', () => {
    const shared = { ...files, 'main.tf': variable('1', 'nodes') + variable() + web('var.size') };
    const caveatsWith = (more: Record<string, string>, varFiles = ['envs/prod.tfvars']) =>
      run({ ...shared, ...more }, { varFiles }).plans[0]?.recommendations[0]?.caveats;
    const others = [expect.stringMatching(/envs\/dev\.tfvars\.json, envs\/staging\.tfvars/)];

    it.each(['terraform.tfvars', 'size.auto.tfvars'])('names the others for %s', (path) => {
      expect(caveatsWith({ [path]: `size = ${big}\n` })).toEqual(others);
    });

    it('names them for a configured file that another one follows', () => {
      const common = { 'envs/common.tfvars': `size = ${big}\n` };
      expect(caveatsWith(common, ['envs/common.tfvars', 'envs/prod.tfvars'])).toEqual(others);
    });

    it('leaves out those that set the size themselves', () => {
      const own = { 'envs/dev.tfvars.json': `{"nodes": 1, "size": ${small}}` };
      const nested = { 'envs/staging.tfvars': `nodes = {\n  size = 1\n}\n` };
      const both = [expect.stringMatching(/\. envs\/staging\.tfvars also/)];
      expect(caveatsWith({ 'terraform.tfvars': `size = ${big}\n`, ...own, ...nested })).toEqual(both);
      const fallback = { 'main.tf': variable('1', 'nodes') + variable(big) + web('var.size') };
      expect(caveatsWith({ ...fallback, ...own })).toEqual(both);
    });
  });

  describe('when no var file is configured', () => {
    const detail = (declared: string, more: Record<string, string> = {}, varFiles: string[] = []) =>
      run(
        {
          'main.tf': declared + web('var.size'),
          'envs/prod.tfvars': `size = ${big}\n`,
          'envs/staging.tfvars': `size = ${small}\n`,
          'envs/dev.tfvars': 'other = 1\n',
          ...more,
        },
        { varFiles },
      ).refusals[0]?.detail;
    const hint =
      'It is set in envs/prod.tfvars, envs/staging.tfvars. Pass the one you deploy with as --var-file / varFiles';

    it('points at the files that set the variable', () => {
      expect(detail(variable())).toBe(`var.size at main.tf:1 has no value in the configuration. ${hint}`);
      expect(detail(variable(small))).toBe(
        `instance_type is m5.large at main.tf:2 but m5.xlarge in state. var.size: ${hint}`,
      );
      expect(detail(variable(), { 'terraform.tfvars': `size = ${small}\n` })).toContain(hint);
    });

    it('refuses an edit that such a file with the same value would override', () => {
      const same = 'The edit of var.size in main.tf may have no effect. It is set in envs/prod.tfvars. Pass the one';
      expect(detail(variable(big))).toContain(same);
      const json = { 'envs/prod.tfvars': '', 'envs/prod.tfvars.json': `{"size": ${big}}` };
      expect(detail(variable(big), json)).toContain('envs/prod.tfvars.json');
      expect(detail(variable('1'), { 'terraform.tfvars': `size = ${big}\n` })).toContain(
        'in terraform.tfvars may have',
      );
      // The state shows that these were not used.
      expect(detail(variable(big), { 'envs/prod.tfvars': '' })).toBeUndefined();
      const map = (type: string) => `{ web = { type = ${type} }, db = { type = ${big} } }`;
      const sizes = (type: string) =>
        run({
          'main.tf': variable(map(big), 'sizes') + web('var.sizes["web"].type'),
          'prod.tfvars': `sizes = ${map(type)}\n`,
        });
      expect(codes(sizes(big))).toEqual(['untraceable-expression']);
      expect(sizes(small).plans).toHaveLength(1);
    });

    it('does not where that would not explain anything', () => {
      expect(detail(variable(), {}, ['envs/staging.tfvars'])).not.toContain('--var-file');
      expect(detail(variable(small, 'size'), { 'envs/prod.tfvars': '', 'envs/staging.tfvars': '' })).not.toContain(
        '--var-file',
      );
    });
  });
});

describe('null for a variable that is not nullable', () => {
  const module = `variable "size" {\n  default = ${big}\n  nullable = false\n}\n${web('var.size')}`;
  const b = 'module.b.aws_instance.web';
  const plan = (argument: string, more = '', files: Record<string, string> = {}) =>
    run(
      {
        'main.tf': `${more}${call('./m')}module "b" {\n  source = "./m"\n  size = ${argument}\n}\n`,
        'm/main.tf': module,
        ...files,
      },
      { change: [a], others: [resource(b)] },
    );

  it('counts as a use of the default', () => {
    expect(codes(plan('null'))).toEqual(['shared-source']);
    expect(codes(plan('var.size', variable('null')))).toEqual(['shared-source']);
  });

  it('is refused when nobody can tell', () => {
    const out = plan('var.on ? null : "c5.large"');
    expect(codes(out)).toEqual(['shared-source']);
    expect(out.refusals[0]?.detail).toMatch(/main\.tf:6/);
  });

  it('leaves other values and nullable variables alone', () => {
    expect(plan('"c5.large"').plans).toHaveLength(1);
    expect(plan('var.size', variable('"c5.large"')).plans).toHaveLength(1);
    for (const nullable of ['', '  nullable = true\n']) {
      const text = `variable "size" {\n  default = ${big}\n${nullable}}\n${web('var.size')}`;
      expect(plan('null', '', { 'm/main.tf': text }).plans).toHaveLength(1);
    }
  });
});

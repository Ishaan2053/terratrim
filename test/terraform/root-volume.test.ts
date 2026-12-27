import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AttributeChange, ManagedResource, Recommendation } from '../../src/core/types.js';
import { applyEdits, planRevert } from '../../src/terraform/edit.js';
import { parseState } from '../../src/terraform/state.js';
import { planEdits, resolveAttribute } from '../../src/terraform/trace.js';

const ROOT = 'aws_instance.web.root_block_device[0]';
const migrate: AttributeChange[] = [
  { attribute: 'type', from: 'gp2', to: 'gp3' },
  { attribute: 'iops', from: null, to: 3000 },
];
const block = { volume_id: 'vol-1', volume_type: 'gp2', volume_size: 100, iops: 300, throughput: 0, encrypted: true };

/** State with an `aws_instance.web`, or one per list entry, each with its own root block. */
function state(blocks: unknown[] = [[block]], more: Record<string, unknown> = {}, sensitive: unknown[] = []) {
  const counted = blocks.length > 1;
  const instances = blocks.map((root_block_device, i) => ({
    ...(counted && { index_key: i }),
    sensitive_attributes: sensitive,
    attributes: {
      id: `i-${i}`,
      instance_type: 'm5.large',
      availability_zone: 'eu-west-1a',
      ebs_block_device: [{ volume_id: 'vol-data', volume_type: 'gp2', volume_size: 500 }],
      root_block_device,
      ...more,
    },
  }));
  const resources = [{ mode: 'managed', type: 'aws_instance', name: 'web', instances }];
  return parseState({ version: 4, resources }, 'us-east-1');
}
const volumes = (resources: ManagedResource[]) => resources.filter((r) => r.kind === 'ebs');
const recommend = (resource: ManagedResource, changes = migrate): Recommendation => ({
  resource,
  changes,
  monthlySavingUsd: 2,
  evidence: [],
  caveats: [],
  guards: [],
});

function run(source: string, resources = state(), wanted = volumes(resources).map((r) => recommend(r))) {
  const files = new Map([['main.tf', source]]);
  const out = planEdits({ files, rootDir: '.', varFiles: [], resources, recommendations: wanted });
  return { ...out, after: out.plans.map(({ plan }) => applyEdits(files, plan.edits).get('main.tf')) };
}
const web = (root: string, extra = '') =>
  `resource "aws_instance" "web" {\n  instance_type = "m5.large"\n${root}${extra}}\n`;
const root = (type = '"gp2"', extra = '') =>
  `  root_block_device {\n    volume_type = ${type}\n    volume_size = 100\n${extra}  }\n`;
const migrated = '  root_block_device {\n    volume_type = "gp3"\n    iops        = 3000\n    volume_size = 100\n  }\n';

describe('the root volume in state', () => {
  it('is a volume of its own, described like an aws_ebs_volume', () => {
    const [instance, volume, ...others] = state([[block]], { tags: { Name: 'web' }, outpost_arn: '' });
    expect(others).toEqual([]);
    expect(instance).toMatchObject({ address: 'aws_instance.web', kind: 'ec2', id: 'i-0' });
    expect(volume).toEqual({
      address: ROOT,
      modulePath: [],
      type: 'aws_instance',
      name: 'web',
      kind: 'ebs',
      id: 'vol-1',
      region: 'eu-west-1',
      attributes: {
        type: 'gp2',
        size: 100,
        iops: 300,
        throughput: 0,
        encrypted: true,
        instance_tags: { Name: 'web' },
        availability_zone: 'eu-west-1a',
        outpost_arn: '',
      },
    });
  });

  it.each([[undefined], [[]], [[{ volume_type: 'gp2' }]], [[{ ...block, volume_id: '' }]], ['odd']])(
    'is left out when state has %j',
    (value) => {
      expect(state([value]).map((r) => r.kind)).toEqual(['ec2']);
    },
  );

  it('is left out when it is sensitive', () => {
    expect(volumes(state([[block]], {}, [[{ type: 'get_attr', value: 'root_block_device' }]]))).toEqual([]);
  });
});

describe('the root volume in source', () => {
  it('is edited inside its block, with the names the block uses', () => {
    const out = run(web(root()));
    expect(out.refusals).toEqual([]);
    expect(out.after).toEqual([web(migrated)]);
    expect(out.plans[0]!.plan.affected).toEqual([ROOT]);
    expect(out.plans[0]!.plan.trail).toEqual([
      { file: 'main.tf', line: 4, description: 'aws_instance.web.root_block_device.volume_type' },
    ]);
  });

  it('follows a variable that only root volumes use', () => {
    const source = `variable "disk" {\n  default = "gp2"\n}\n${web(root('var.disk', '    iops = 300\n'))}`;
    expect(run(source).after).toEqual([source.replace('"gp2"', '"gp3"').replace('iops = 300', 'iops = 3000')]);
  });

  it('lowers figures that the block sets, and does not add one that it lacks', () => {
    const resources = state([[{ ...block, volume_type: 'gp3', iops: 6000, throughput: 500 }]]);
    const lower = [
      { attribute: 'iops', from: 6000, to: 3000 },
      { attribute: 'throughput', from: 500, to: 125 },
    ];
    const wanted = [recommend(resources[1]!, lower)];
    const source = web(root('"gp3"', '    iops = 6000\n    throughput = 500\n'));
    expect(run(source, resources, wanted).after).toEqual([source.replace('6000', '3000').replace('500\n', '125\n')]);
    const partial = run(source.replace('    throughput = 500\n', ''), resources, wanted);
    expect(partial.plans).toEqual([]);
    expect(partial.refusals).toMatchObject([{ code: 'untraceable-expression' }]);
  });

  it('leaves the size of the instance to the instance', () => {
    const resources = state();
    const resize = [{ attribute: 'instance_type', from: 'm5.large', to: 'm6a.large' }];
    const out = run(web(root()), resources, [recommend(resources[0]!, resize), recommend(resources[1]!)]);
    expect(out.refusals).toEqual([]);
    expect(out.plans.map((p) => p.plan.affected)).toEqual([['aws_instance.web'], [ROOT]]);
    expect(out.after).toEqual([web(root()).replace('m5.large', 'm6a.large'), web(migrated)]);
  });

  it('reads back what the source says', () => {
    const [instance, volume] = state();
    const files = new Map([['main.tf', web(migrated)]]);
    const read = (r: ManagedResource, name: string) => resolveAttribute({ files, rootDir: '.', varFiles: [] }, r, name);
    expect(read(volume!, 'type')).toEqual({ kind: 'value', value: 'gp3' });
    expect(read(volume!, 'iops')).toEqual({ kind: 'value', value: 3000 });
    expect(read(volume!, 'throughput')).toEqual({ kind: 'absent' });
    expect(read(instance!, 'type')).toEqual({ kind: 'absent' });
  });

  const data = '  ebs_block_device {\n    device_name = "/dev/sdf"\n    volume_type = var.disk\n  }\n';
  const disk = 'variable "disk" {\n  default = "gp2"\n}\n';
  it.each([
    ['no block', web(''), 'untraceable-expression'],
    ['no volume type', web('  root_block_device {\n    volume_size = 100\n  }\n'), 'untraceable-expression'],
    ['two blocks', web(root() + root()), 'untraceable-expression'],
    [
      'a dynamic block',
      web(
        '  dynamic "root_block_device" {\n    for_each = [1]\n    content {\n      volume_type = "gp2"\n    }\n  }\n',
      ),
      'untraceable-expression',
    ],
    ['a dynamic block beside it', web(`${root()}  dynamic "root_block_device" {\n  }\n`), 'untraceable-expression'],
    ['one line', web('  root_block_device { volume_type = "gp2" }\n'), 'untraceable-expression'],
    ['an expression', web(root('var.fast ? "io2" : "gp2"')), 'untraceable-expression'],
    ['another type than in state', web(root('"io2"')), 'drift'],
    [
      'an ignored block',
      web(root(), '  lifecycle {\n    ignore_changes = [root_block_device]\n  }\n'),
      'ignored-by-lifecycle',
    ],
    [
      'an ignored attribute of the block',
      web(root(), '  lifecycle {\n    ignore_changes = [root_block_device[0].volume_type]\n  }\n'),
      'ignored-by-lifecycle',
    ],
    ['a value shared with data volumes', disk + web(root('var.disk') + data), 'shared-source'],
    [
      'a value shared with a separate volume',
      `${disk + web(root('var.disk'))}resource "aws_ebs_volume" "d" {\n  type = var.disk\n}\n`,
      'shared-source',
    ],
    [
      'a reader of the block',
      `${web(root())}output "disk" {\n  value = aws_instance.web.root_block_device[0].volume_type\n}\n`,
      'shared-source',
    ],
  ])('is refused with %s', (_, source, code) => {
    const out = run(source);
    expect(out.plans).toEqual([]);
    expect(out.refusals.map((r) => [r.address, r.code])).toEqual([[ROOT, code]]);
  });

  it('needs every instance of the resource to agree', () => {
    const both = state([[block], [{ ...block, volume_id: 'vol-2' }]]);
    expect(run(web(root()), both).plans[0]!.plan.affected).toHaveLength(2);
    expect(run(web(root()), both, [recommend(volumes(both)[0]!)]).refusals[0]?.code).toBe('shared-source');
    // The second instance would change too, although state does not say which volume it has.
    const unclear = state([[block], []]);
    expect(run(web(root()), unclear).refusals.map((r) => r.code)).toEqual(['shared-source']);
  });

  it('changes only its own lines, reaches the target and can be undone, whatever surrounds it', () => {
    const line = fc.constantFrom(
      '    encrypted = true\n',
      '    # volume_type = "gp2"\n',
      '\n',
      '    tags = { volume_type = "gp2" }\n',
    );
    const around = fc.constantFrom(
      '',
      '  # root_block_device {}\n',
      '  ebs_block_device {\n    volume_type = "gp2"\n  }\n',
    );
    const layout = fc.record({
      before: around,
      after: around,
      first: line,
      last: line.filter((text) => !text.includes('encrypted')),
      throughput: fc.option(fc.integer({ min: 126, max: 1000 })),
      crlf: fc.boolean(),
    });
    fc.assert(
      fc.property(layout, ({ before, after, first, last, throughput, crlf }) => {
        fc.pre(!(first.includes('tags') && last.includes('tags')));
        const nl = (text: string) => (crlf ? text.replaceAll('\n', '\r\n') : text);
        const build = (own: string) => nl(web(`${before}  root_block_device {\n${first}${own}${last}  }\n${after}`));
        const changes = [...migrate, ...(throughput ? [{ attribute: 'throughput', from: null, to: throughput }] : [])];
        const resources = state();
        const source = build('    volume_type = "gp2"\n');
        const out = run(source, resources, [recommend(resources[1]!, changes)]);
        expect(out.refusals).toEqual([]);
        const added = throughput ? `    throughput  = ${throughput}\n` : '';
        const result = build(`    volume_type = "gp3"\n    iops        = 3000\n${added}`);
        expect(out.after).toEqual([result]);

        const later = `# later${crlf ? '\r' : ''}\n`;
        const head = new Map([['main.tf', later + result]]);
        const reverted = planRevert(new Map([['main.tf', source]]), out.plans[0]!.plan.edits, head);
        expect(reverted?.get('main.tf')).toBe(later + source);
      }),
    );
  });
});

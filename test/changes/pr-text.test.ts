import { describe, expect, it } from 'vitest';
import { renderChangePr, renderRevertPr } from '../../src/changes/pr-text.js';
import type { Change } from '../../src/core/types.js';
import { change } from './sample.js';

function named(address: string): Change {
  const result = change({ reason: 'cpu_percent stayed above 80', prNumber: 12, mergeCommit: 'abc123' });
  result.recommendations[0]!.resource.address = address;
  return result;
}

describe('renderChangePr', () => {
  it('lists only guards that can trip', () => {
    const [item] = change().recommendations;
    const guards = [
      { ...item!.guards[0]!, metric: 'volume_iops' as const, breachWhen: 'below' as const, threshold: 0 },
    ];
    const { body } = renderChangePr(change({ recommendations: [{ ...item!, guards: [...item!.guards, ...guards] }] }));
    expect(body).toContain('CPU above 80%');
    expect(body).not.toContain('Volume IOPS');
  });

  it('says what changes, why, what it saves and what happens next', () => {
    const { title, body, commitMessage } = renderChangePr(change());
    expect(title).toBe('Resize module.api["eu"].aws_instance.web[0] to m5.large (saves about $70.08/month)');
    expect(body).toContain('| `module.api["eu"].aws_instance.web[0]` | `instance_type` | `m5.xlarge` | `m5.large` |');
    expect(body).toContain('$70.08 per month**, at on-demand list prices');
    expect(body).toContain('| CPU, p99 | 20% | 40% | 80% |');
    expect(body).toContain('| Days of data | 14 | - | - |');
    expect(body).toContain('1. `main.tf:3` module.api → var.instance\\_type');
    expect(body).toContain('- The instance restarts.');
    expect(body).toContain('- CPU above 80% for 3 datapoints in a row');
    expect(body).toContain('- Freeable memory below 1.00 GiB for one datapoint');
    expect(body).toContain('terratrim:ignore');
    expect(commitMessage).toContain('instance_type m5.xlarge -> m5.large');
  });

  it('shows an attribute that was absent', () => {
    const inserted = change();
    inserted.recommendations[0]!.changes = [{ attribute: 'iops', from: null, to: 4000 }];
    expect(renderChangePr(inserted).body).toContain('| `iops` | not set | `4000` |');
    expect(renderRevertPr(inserted).body).toContain('| `iops` | `4000` | not set |');
  });

  it('names every figure that is lowered, and says that closing it decides about the attributes', () => {
    const lowered = change();
    lowered.recommendations[0]!.changes = [
      { attribute: 'iops', from: 10_000, to: 3000 },
      { attribute: 'throughput', from: 1000, to: 125 },
    ];
    const { title, body, commitMessage } = renderChangePr(lowered);
    const subject = 'module.api["eu"].aws_instance.web[0] to iops 3000, throughput 125';
    expect(title).toBe(`Resize ${subject} (saves about $70.08/month)`);
    expect(commitMessage).toContain(`Resize ${subject}\n`);
    expect(renderRevertPr(lowered).title).toBe(`Revert resize of ${subject}`);
    expect(body).toContain('will not suggest lowering these attributes of these resources again, to any figure.');
    expect(body).not.toContain('this size');
    expect(renderChangePr(change()).body).toContain('will not suggest this size for these resources again.');
  });

  it('names a volume type without the figures that come with it', () => {
    const migrated = change();
    migrated.recommendations[0]!.changes = [
      { attribute: 'type', from: 'gp2', to: 'gp3' },
      { attribute: 'iops', from: null, to: 3000 },
    ];
    const { title, body } = renderChangePr(migrated);
    expect(title).toContain('web[0] to gp3 (saves');
    expect(body).toContain('will not suggest this size');
  });

  it('stays within GitHub limits for a very large group', () => {
    const large = change();
    const template = large.recommendations[0]!;
    large.recommendations = Array.from({ length: 500 }, (_, index) => ({
      ...template,
      resource: { ...template.resource, address: `aws_instance.${'long'.repeat(60)}[${index}]` },
    }));
    const { title, body } = renderChangePr(large);
    expect(title.length).toBeLessThanOrEqual(256);
    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain('480 more resources');
    expect(body).toContain('$35,040.00 per month');
  });
});

it('lists where each value is set on its own', () => {
  const several = change();
  const hop = (line: number, description: string) => ({ file: 'main.tf', line, description });
  several.plan.trail = [hop(1, 'a'), hop(9, 'big'), { ...hop(2, 'b'), start: true }, hop(9, 'big')];
  expect(renderChangePr(several).body).toContain(
    '1. `main.tf:1` a\n2. `main.tf:9` big\n\nand\n\n1. `main.tf:2` b\n2. `main.tf:9` big',
  );
});

describe('untrusted names', () => {
  const render = (address: string) => [renderChangePr(named(address)), renderRevertPr(named(address))];

  it('cannot end a code span or a table cell', () => {
    for (const { body } of render('aws_instance.web["a`` <img src=x> ` | b"]')) {
      expect(body).toContain('| ``` aws_instance.web["a`` <img src=x> ` \\| b"] ``` |');
    }
  });

  it('cannot add lines, trailers, mentions or issue links', () => {
    for (const { title, body, commitMessage } of render(
      'x["a\n\nCo-authored-by: b\u2028## Owned @octocat fixes #1\u202e"]',
    )) {
      expect(title).not.toMatch(/\n/);
      expect(commitMessage).not.toMatch(/^Co-authored-by/m);
      expect(body).not.toMatch(/^## Owned/m);
      for (const output of [title, body, commitMessage]) {
        expect(output).not.toMatch(/@octocat|#1\b(?!2)|[\u2028\u202e]/);
      }
    }
  });

  it('cannot inject Markdown through prose', () => {
    const hostile = change({ reason: '[click](https://evil.test) <b>x</b> `y`' });
    hostile.recommendations[0]!.caveats = ['![x](https://evil.test/a.png) | *bold*'];
    hostile.plan.trail[0]!.description = '<script>';
    const { body } = renderChangePr(hostile);
    expect(body).toContain('!\\[x\\](https:\u200b//evil.test/a.png) \\| \\*bold\\*');
    expect(body).toContain('&lt;script&gt;');
    expect(renderRevertPr(hostile).body).toContain('\\[click\\](https:\u200b//evil.test) &lt;b&gt;x&lt;/b&gt; \\`y\\`');
  });
});

describe('renderRevertPr', () => {
  it('says why, links the original and warns that it must be applied', () => {
    const { title, body, commitMessage } = renderRevertPr(named('aws_instance.web'));
    expect(title).toBe('Revert resize of aws_instance.web to m5.large');
    expect(body).toContain('This undoes #12.');
    expect(body).toContain('> cpu\\_percent stayed above 80');
    expect(body).toContain('| `m5.large` | `m5.xlarge` |');
    expect(body).toContain('never applies Terraform');
    expect(commitMessage).toContain('abc123');
  });
  it('names other resources that the revert would resize, however many and whatever they are called', () => {
    const addresses = Array.from({ length: 25 }, (_, index) => `aws_instance.new${index}`);
    const { body } = renderRevertPr(named('aws_instance.web'), { addresses, problems: ['main.tf:1 <b>'] });
    expect(body).toContain('- `aws_instance.new19`\n- and 5 more');
    expect(body).toContain('by now: main.tf:1 &lt;b&gt;');
    expect(renderRevertPr(named('aws_instance.web')).body).not.toMatch(/Other resources|Check the plan/);
  });
});

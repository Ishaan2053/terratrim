import { expect, it } from 'vitest';
import { loadConfig } from '../../src/configuration/config.js';
import type { ChangeState } from '../../src/core/lifecycle.js';
import type { Change } from '../../src/core/types.js';
import { jsonFormat } from '../../src/notifications/formats/json.format.js';
import { slackFormat } from '../../src/notifications/formats/slack.format.js';
import { toNotification } from '../../src/notifications/notification.js';
import { change } from '../changes/sample.js';

const config = loadConfig({ TERRATRIM_REPO: 'acme/infra' }, import.meta.dirname);
const notify = (to: ChangeState, reason: string, over: Partial<Change> = {}) =>
  toNotification(
    { id: 'n-1', attempt: 1, event: { changeId: 'abc', at: Date.UTC(2026, 0, 2), from: 'watching', to, reason } },
    change({ state: to, prNumber: 7, ...over }),
    config,
  );
const slackText = (...args: Parameters<typeof notify>) =>
  (slackFormat.render(notify(...args)) as { text: string }).text;

it('describes the move and the change as JSON, without attributes from the state', () => {
  expect(jsonFormat.render(notify('regressed', 'CPU high'))).toEqual({
    id: 'n-1',
    type: 'change.regressed',
    timestamp: '2026-01-02T00:00:00.000Z',
    data: {
      repository: 'acme/infra',
      changeId: 'abc',
      state: 'regressed',
      previousState: 'watching',
      reason: 'CPU high',
      monthlySavingUsd: 70.08,
      resources: [
        {
          address: 'module.api["eu"].aws_instance.web[0]',
          region: 'eu-west-1',
          changes: [{ attribute: 'instance_type', from: 'm5.xlarge', to: 'm5.large' }],
        },
      ],
      pullRequest: { number: 7, url: 'https://github.com/acme/infra/pull/7' },
      revertPullRequest: null,
    },
  });
});

it('says the same in every attempt, however far the change has moved meanwhile', () => {
  const late = notify('regressed', 'CPU high', { state: 'reverted', reason: 'Merged', revertPrNumber: 8 });
  expect(late).toEqual(notify('regressed', 'CPU high'));
  expect(notify('revert_open', 'r', { revertPrNumber: 8 }).revertPullRequest?.number).toBe(8);
});

it('writes a short message for Slack that links the pull request', () => {
  expect(slackText('regressed', 'CPU high')).toBe(
    [
      '*Regressed* in acme/infra: `module.api["eu"].aws_instance.web[0]`',
      'instance_type m5.xlarge → m5.large, about $70.08 a month',
      'CPU high',
      '<https://github.com/acme/infra/pull/7|Pull request #7>',
    ].join('\n'),
  );
  expect(slackText('revert_open', 'r', { revertPrNumber: 8 })).toContain(
    '<https://github.com/acme/infra/pull/8|Revert pull request #8>',
  );
});

it('names one resource and counts the others', () => {
  const [item] = change().recommendations;
  expect(slackText('verified', 'fine', { recommendations: [item!, item!, item!] })).toContain('` and 2 more\n');
});

it('lets no text mention people, make links or add lines in Slack', () => {
  const evil = '<!channel> & <https://evil.example|click>\n*x*`\u202e';
  const [item] = change().recommendations;
  const resource = { ...item!.resource, address: `aws_instance.web["${evil}"]` };
  const text = slackText('regressed', evil, {
    recommendations: [{ ...item!, resource, changes: [{ attribute: evil, from: evil, to: evil }] }],
  });
  expect(text.split('\n')).toHaveLength(4);
  expect(text.match(/<[^>]*>/g)).toEqual(['<https://github.com/acme/infra/pull/7|Pull request #7>']);
  expect(text).toContain('&lt;!channel&gt; &amp; &lt;https://evil.example|click&gt;');
  expect(text.split('\n')[0]!.match(/`/g)).toHaveLength(2);
  expect(text).not.toContain('\u202e');
  expect(slackText('inconclusive', '&'.repeat(5000)).length).toBeLessThan(4000);
});

import type { PullRequestLink } from '../../configuration/pull-request-link.js';
import { usd } from '../../core/values.js';
import type { WebhookFormat } from './webhook-format.js';

/** Keeps an ordinary message well below the 4,000 characters that Slack recommends. */
const MAX_VALUE = 500;

/** For incoming webhooks: https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks */
export const slackFormat: WebhookFormat = {
  render({ state, repository, reason, monthlySavingUsd, resources, pullRequest, revertPullRequest }) {
    const [first] = resources;
    const others = resources.length > 1 ? ` and ${resources.length - 1} more` : '';
    const steps = first?.changes.map(({ attribute, from, to }) => `${attribute} ${from ?? 'unset'} → ${to}`) ?? [];
    const links = [link('Pull request', pullRequest), link('Revert pull request', revertPullRequest)];
    const lines = [
      `*${title(state)}* in ${safe(repository)}: \`${safe(first?.address ?? '').replaceAll('`', "'")}\`${others}`,
      `${safe(steps.join(', '))}, about ${usd(monthlySavingUsd)} a month`,
      safe(reason),
      links.filter(Boolean).join(' · '),
    ];
    return { text: lines.filter(Boolean).join('\n') };
  },
};

/** `revert_open` -> `Revert open`. */
const title = (state: string): string => `${state.charAt(0).toUpperCase()}${state.slice(1).replaceAll('_', ' ')}`;

const link = (text: string, pullRequest: PullRequestLink | null): string =>
  pullRequest ? `<${pullRequest.url}|${text} #${pullRequest.number}>` : '';

/** One short line in which nothing mentions people or makes a link. Slack asks for exactly these three replacements. */
function safe(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\p{Cf}/gu, '');
  const short = line.length > MAX_VALUE ? `${line.slice(0, MAX_VALUE)}...` : line;
  return short.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

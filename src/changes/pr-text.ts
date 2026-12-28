import type { Change, Guard, Recommendation, TraceHop } from '../core/types.js';
import { splitTrail, totalSaving, usd } from '../core/values.js';
import type { ConsumerSearch } from '../terraform/find-consumers.js';
import { replacesOnlyFigures } from './proposal.js';

export interface PrText {
  title: string;
  body: string;
  commitMessage: string;
}

/** GitHub rejects bodies over 65,536 characters, and nobody reads the 50th identical instance. */
const MAX_RESOURCES = 20;
const MAX_TITLE = 200;
const MAX_VALUE = 300;

const METRIC_LABELS: Record<Guard['metric'], string> = {
  cpu_percent: 'CPU',
  memory_used_percent: 'Memory used',
  freeable_memory_bytes: 'Freeable memory',
  db_connections: 'Database connections',
  read_latency_seconds: 'Read latency',
  write_latency_seconds: 'Write latency',
  network_bytes_per_second: 'Network',
  status_check_failed: 'Failed status checks',
  volume_iops: 'Volume IOPS',
  volume_throughput_mibps: 'Volume throughput',
  volume_peak_iops: 'Volume IOPS in the busiest minute',
  volume_peak_throughput_mibps: 'Volume throughput in the busiest minute',
};

/** One line, no control or text-direction characters, and nothing GitHub turns into a mention or issue link. */
function plain(value: string | number): string {
  const line = String(value)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/[@#](?=\w)/g, '$&\u200b');
  return line.length > MAX_VALUE ? `${line.slice(0, MAX_VALUE)}...` : line;
}

/** Prose inside Markdown. */
function text(value: string): string {
  return plain(value)
    .replace(/[\\`*_[\]~|]/g, '\\$&')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/:\/\//g, ':\u200b//');
}

/** A code span whose fence is longer than any backtick run inside it. */
function code(value: string | number): string {
  const content = plain(value);
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest > 0 ? ' ' : '';
  return `${fence}${pad}${content}${pad}${fence}`;
}

/** Table cells split on a pipe even inside a code span, unless it is escaped. */
function codeCell(value: string | number): string {
  return code(value).replace(/\|/g, '\\|');
}

function table(header: string[], rows: string[][]): string {
  return [header, header.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

function subject(change: Change): string {
  const first = change.recommendations[0];
  const step = first?.changes[0];
  if (!first || !step) return 'resource sizes';
  const others = change.recommendations.length - 1;
  const name = plain(first.resource.address) + (others > 0 ? ` and ${others} more` : '');
  // A type speaks for itself, a figure does not.
  const figures = first.changes.map(({ attribute, to }) => `${plain(attribute)} ${plain(to)}`).join(', ');
  return `${name} to ${typeof step.to === 'number' ? figures : plain(step.to)}`;
}

function clip(title: string): string {
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 3)}...` : title;
}

function shown(change: Change): Recommendation[] {
  return change.recommendations.slice(0, MAX_RESOURCES);
}

function omitted(change: Change): string[] {
  const count = change.recommendations.length - MAX_RESOURCES;
  return count > 0 ? [`${count} more resources are changed in the same way and not listed here.`] : [];
}

function sideEffects({ addresses, problems }: ConsumerSearch): string[] {
  const listed = addresses.slice(0, MAX_RESOURCES).map((address) => `- ${code(address)}`);
  if (addresses.length > MAX_RESOURCES) listed.push(`- and ${addresses.length - MAX_RESOURCES} more`);
  return [
    ...(listed.length > 0
      ? [
          '**Other resources use this value too.** They started after the change, and merging this resizes them as well:',
          listed.join('\n'),
        ]
      : []),
    ...(problems[0] !== undefined
      ? [
          `**Check the plan.** Terratrim could not tell which other resources use this value by now: ${text(problems[0])}`,
        ]
      : []),
  ];
}

function guardLine(guard: Guard): string {
  const limit =
    guard.metric === 'freeable_memory_bytes'
      ? `${(guard.threshold / 2 ** 30).toFixed(2)} GiB`
      : guard.metric.endsWith('_percent')
        ? `${Number(guard.threshold.toFixed(1))}%`
        : guard.metric.endsWith('_seconds')
          ? `${Number((guard.threshold * 1000).toFixed(2))} ms`
          : guard.metric === 'network_bytes_per_second'
            ? `${(guard.threshold / 1e6).toFixed(1)} MB/s`
            : guard.metric.endsWith('_mibps')
              ? `${Number(guard.threshold.toFixed(1))} MiB/s`
              : String(Number(guard.threshold.toFixed(2)));
  const points = guard.sustainedPoints === 1 ? 'one datapoint' : `${guard.sustainedPoints} datapoints in a row`;
  return `- ${METRIC_LABELS[guard.metric]} ${guard.breachWhen} ${limit} for ${points}`;
}

function trailList(trail: TraceHop[]): string {
  return trail
    .map((hop, index) => `${index + 1}. ${code(`${hop.file}:${hop.line}`)} ${text(hop.description)}`)
    .join('\n');
}

function unique(lines: string[]): string[] {
  return [...new Set(lines)];
}

export function renderChangePr(change: Change): PrText {
  const total = usd(totalSaving(change.recommendations));
  const title = clip(`Resize ${subject(change)} (saves about ${total}/month)`);
  const caveats = unique(change.recommendations.flatMap((item) => item.caveats.map((caveat) => `- ${text(caveat)}`)));
  // A guard below zero only asks for data to arrive.
  const canTrip = ({ breachWhen, threshold }: Guard) => breachWhen === 'above' || threshold > 0;
  const guards = unique(change.recommendations.flatMap((item) => item.guards.filter(canTrip).map(guardLine)));
  // What `decisions` remembers of a pull request that was turned down.
  const declined = change.recommendations.some(({ changes }) => replacesOnlyFigures(changes))
    ? 'lowering these attributes of these resources again, to any figure'
    : 'this size for these resources again';

  const trails = splitTrail(change.plan.trail);

  const sections = [
    '## What changes',
    table(
      ['Resource', 'Attribute', 'From', 'To'],
      shown(change).flatMap((item) =>
        item.changes.map((step) => [
          codeCell(item.resource.address),
          codeCell(step.attribute),
          step.from === null ? 'not set' : codeCell(step.from),
          codeCell(step.to),
        ]),
      ),
    ),
    ...omitted(change),
    `**Estimated saving: ${total} per month**, at on-demand list prices. Reserved instances, savings plans and negotiated discounts are not included, so your bill may change by less.`,
    '## Evidence',
    ...shown(change).flatMap((item) => [
      `### ${code(item.resource.address)}`,
      table(
        ['Measure', 'Observed', 'Expected after', 'Limit'],
        item.evidence.map((row) => [
          text(row.label),
          text(row.observed),
          text(row.projected ?? '-'),
          text(row.limit ?? '-'),
        ]),
      ),
    ]),
    '## Where the value is set',
    // Text in between, or Markdown would make one list of them.
    trails.slice(0, MAX_RESOURCES).map(trailList).join('\n\nand\n\n'),
    ...(trails.length > MAX_RESOURCES ? [`and ${trails.length - MAX_RESOURCES} more`] : []),
    ...(caveats.length > 0 ? ['## Before you merge', caveats.join('\n')] : []),
    '## After you merge',
    'Terratrim never applies Terraform. Once your own pipeline has applied this change, it watches the affected resources and opens a revert pull request if it sees:',
    guards.length > 0 ? guards.join('\n') : '- No automatic checks are available for this change.',
    '## Not wanted?',
    `Close this pull request and Terratrim will not suggest ${declined}. To opt a resource out for good, tag it \`terratrim:ignore = "true"\` or add the attribute to \`ignore_changes\` in its \`lifecycle\` block.`,
  ];

  const steps = shown(change).flatMap((item) =>
    item.changes.map(
      (step) =>
        `- ${plain(item.resource.address)}: ${plain(step.attribute)} ${step.from === null ? 'not set' : plain(step.from)} -> ${plain(step.to)}`,
    ),
  );
  const commitMessage = [
    clip(`Resize ${subject(change)}`),
    [...steps, ...omitted(change)].join('\n'),
    `Estimated saving: ${total} per month at on-demand list prices.`,
  ].join('\n\n');

  return { title, body: `${sections.join('\n\n')}\n`, commitMessage };
}

/** `newConsumers` are the resources that use the value but were not part of the change. */
export function renderRevertPr(change: Change, newConsumers: ConsumerSearch = { addresses: [], problems: [] }): PrText {
  const reason = change.reason ?? 'A watched metric went past its limit.';
  const title = clip(`Revert resize of ${subject(change)}`);
  const original = change.prNumber === null ? 'an earlier pull request' : `#${change.prNumber}`;
  const sections = [
    `This undoes ${original}. After that change was deployed, a watched metric went past its limit:`,
    `> ${text(reason)}`,
    '## What changes back',
    table(
      ['Resource', 'Attribute', 'From', 'Back to'],
      shown(change).flatMap((item) =>
        item.changes.map((step) => [
          codeCell(item.resource.address),
          codeCell(step.attribute),
          codeCell(step.to),
          step.from === null ? 'not set' : codeCell(step.from),
        ]),
      ),
    ),
    ...omitted(change),
    ...sideEffects(newConsumers),
    '## What to do',
    'If the smaller size is the cause, merge this and apply it: Terratrim never applies Terraform, so nothing is restored until you do. Resizing can restart the resource.',
    'If something else caused it, close this pull request. The smaller size stays and Terratrim stops watching this change.',
  ];
  const commitMessage = [
    title,
    `Reason: ${plain(reason)}`,
    ...(change.mergeCommit === null ? [] : [`Reverts the resize merged in ${plain(change.mergeCommit)}.`]),
  ].join('\n\n');
  return { title, body: `${sections.join('\n\n')}\n`, commitMessage };
}

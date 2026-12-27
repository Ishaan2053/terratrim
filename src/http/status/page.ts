import type { ChangeState } from '../../core/lifecycle.js';
import type { Refusal } from '../../core/types.js';
import { usd } from '../../core/values.js';
import type { ChangeSummary } from '../changes/change.dto.js';
import { iso } from '../schema.js';
import { type Html, html, trusted } from './html.js';
import { STYLE } from './page.style.js';

export interface PageData {
  repo: string;
  dryRun: boolean;
  changes: ChangeSummary[];
  unreadable: string[];
  refusals: Refusal[];
  /** Null before the first successful scan. */
  lastScanAt: number | null;
  lastScanOk: boolean | null;
  /** Loads itself again every minute. Can be turned off, because it moves what someone is reading. */
  refresh: boolean;
}

type Tone = 'good' | 'bad' | 'warn' | 'busy' | 'soft';
type Section = 'attention' | 'progress' | 'finished';

const STATE: Record<ChangeState, { label: string; tone: Tone; section: Section }> = {
  regressed: { label: 'Regressed', tone: 'bad', section: 'attention' },
  revert_open: { label: 'Revert open', tone: 'bad', section: 'attention' },
  stalled: { label: 'Never deployed', tone: 'warn', section: 'attention' },
  inconclusive: { label: 'Inconclusive', tone: 'warn', section: 'attention' },
  proposed: { label: 'Proposed', tone: 'busy', section: 'progress' },
  pr_open: { label: 'In review', tone: 'busy', section: 'progress' },
  merged: { label: 'Merged', tone: 'busy', section: 'progress' },
  watching: { label: 'Watching', tone: 'busy', section: 'progress' },
  verified: { label: 'Verified', tone: 'good', section: 'finished' },
  reverted: { label: 'Reverted', tone: 'soft', section: 'finished' },
  closed: { label: 'Closed', tone: 'soft', section: 'finished' },
  superseded: { label: 'Superseded', tone: 'soft', section: 'finished' },
  revert_closed: { label: 'Revert declined', tone: 'soft', section: 'finished' },
};
const NOTHING = html``;

export function renderPage(data: PageData): string {
  const newestFirst = data.changes.toReversed();
  const inSection = (section: Section) => newestFirst.filter(({ state }) => STATE[state].section === section);
  const attention = inSection('attention');
  const progress = inSection('progress');
  const finished = inSection('finished');
  const inState = (...states: ChangeState[]) => data.changes.filter(({ state }) => states.includes(state));

  const page = html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${data.refresh ? html`<meta http-equiv="refresh" content="60">` : NOTHING}
<title>${data.repo} - Terratrim</title>
<style>${trusted(STYLE)}</style>
</head>
<body>
<header>
<p class="soft">Terratrim</p>
<h1>${data.repo}</h1>
<p class="soft">${scanLine(data)}</p>
${data.dryRun ? html`<p class="note"><strong>Dry run.</strong> Findings are listed, but no pull request is opened. Set <code>TERRATRIM_DRY_RUN=false</code> and restart when you agree with them.</p>` : NOTHING}
${data.unreadable.length > 0 ? html`<p class="note"><strong>Stored changes that cannot be read:</strong> ${data.unreadable.join(', ')}</p>` : NOTHING}
<dl class="figures">
<div class="main"><dt>Verified saving</dt><dd>${usd(total(inState('verified')))} <small class="soft">a month</small></dd></div>
<div><dt>In progress</dt><dd>${usd(total(progress))}</dd></div>
<div><dt>Open pull requests</dt><dd>${inState('pr_open', 'revert_open').length}</dd></div>
<div><dt>Being watched</dt><dd>${inState('watching').length}</dd></div>
</dl>
</header>
<main>
${attention.length > 0 ? changeList('Needs attention', attention) : NOTHING}
${progress.length > 0 ? changeList('In progress', progress) : NOTHING}
${finished.length > 0 ? changeList('Finished', finished) : NOTHING}
${data.changes.length > 0 ? NOTHING : html`<h2>Changes</h2><p class="soft">${nothingYet(data)}</p>`}
${refusalList(data.refusals)}
</main>
<footer>
<p>Savings are estimates at on-demand list prices.</p>
<ul>
<li>${data.refresh ? html`Reloads every minute. <a href="/?refresh=off">Stop reloading</a>` : html`<a href="/">Reload every minute</a>`}</li>
<li><a href="/docs">API documentation</a></li>
</ul>
</footer>
</body>
</html>
`;
  return page.text;
}

const total = (changes: ChangeSummary[]): number => changes.reduce((sum, change) => sum + change.monthlySavingUsd, 0);

function scanLine({ lastScanAt, lastScanOk }: PageData): Html {
  const last = lastScanAt === null ? html`No scan has finished yet.` : html`Last scan ${time(iso(lastScanAt))}.`;
  return lastScanOk === false
    ? html`${last} <strong class="bad">The latest attempt failed, see the log.</strong>`
    : last;
}

function nothingYet({ lastScanAt, refusals }: PageData): string {
  if (lastScanAt === null) return 'None yet. They appear here when the first scan has finished.';
  if (refusals.length > 0) return 'None yet. The latest scan left every resource alone, for the reasons below.';
  return 'None yet, and the latest scan found nothing to judge. Does the state hold EC2, RDS or EBS resources?';
}

const time = (at: string): Html => html`<time datetime="${at}">${at.slice(0, 16).replace('T', ' ')} UTC</time>`;

const changeList = (title: string, changes: ChangeSummary[]): Html => html`<section>
<h2>${title} <span>(${changes.length})</span></h2>
<ul class="list">${changes.map(changeItem)}</ul>
</section>`;

function changeItem(change: ChangeSummary): Html {
  const { label, tone } = STATE[change.state];
  // Resources that ship together usually change in the same way, which is worth saying once.
  const steps = new Set(
    change.resources.flatMap(({ changes }) =>
      changes.map(({ attribute, from, to }) => `${attribute}: ${from ?? 'not set'} → ${to}`),
    ),
  );
  const pull = (text: string, link: ChangeSummary['pullRequest']) =>
    link ? html`<li><a href="${link.url}">${text} #${link.number}</a></li>` : NOTHING;
  return html`<li class="change">
<p class="state ${tone}">${label}</p>
<div class="body">
${change.resources.map(({ address }) => html`<h3><code>${address}</code></h3>`)}
${[...steps].map((step) => html`<p><code>${step}</code></p>`)}
${change.reason ? html`<p class="soft">${change.reason}</p>` : NOTHING}
<ul class="links">
${pull('Pull request', change.pullRequest)}${pull('Revert', change.revertPullRequest)}
<li><a href="/changes/${encodeURIComponent(change.id)}">Evidence and history</a></li>
<li class="soft">Updated ${time(change.updatedAt)}</li>
</ul>
</div>
<p class="saving"><strong>${usd(change.monthlySavingUsd)}</strong> <span class="soft">a month</span></p>
</li>
`;
}

const refusalList = (refusals: Refusal[]): Html => html`<section>
<h2>Left alone <span>(${refusals.length})</span></h2>
${
  refusals.length === 0
    ? html`<p class="soft">Nothing to report.</p>`
    : html`<ul class="list">${refusals.map(
        ({ address, code, detail }) => html`<li class="refusal">
<h3><code>${address}</code></h3>
<p>${code.replaceAll('-', ' ')}</p>
<p class="soft">${detail}</p>
</li>
`,
      )}</ul>`
}
</section>`;

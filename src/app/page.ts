import { createHash } from 'node:crypto';
import type { ChangeState, Refusal } from '../core/types.js';
import { usd } from '../text/terminal.js';
import type { changeSummary } from './views.js';

type Summary = ReturnType<typeof changeSummary>;

export interface PageData {
  repo: string;
  dryRun: boolean;
  changes: Summary[];
  unreadable: string[];
  refusals: Refusal[];
  /** Null before the first successful scan. */
  lastScanAt: number | null;
  lastScanOk: boolean | null;
}

const TONE: Partial<Record<ChangeState, string>> = {
  verified: 'good',
  regressed: 'bad',
  revert_open: 'bad',
  stalled: 'warn',
  inconclusive: 'warn',
};

const STYLE = `
:root{color-scheme:light dark;--line:light-dark(#d9dde3,#30363f);--soft:light-dark(#5b6472,#9aa4b2);
--good:light-dark(#176b3a,#5fd08a);--bad:light-dark(#a3231f,#ff8a80);--warn:light-dark(#7a5200,#f0c060)}
body{font:15px/1.5 system-ui,sans-serif;max-width:72rem;margin:0 auto;padding:1.5rem 1rem 4rem;
background:light-dark(#fff,#14171c);color:light-dark(#1b1f26,#e6e9ee)}
h1{font-size:1.4rem;margin:0}h2{font-size:1.05rem;margin:2.5rem 0 .5rem}
p,dl{margin:.25rem 0}.soft,dt,th{color:var(--soft)}
dl{display:flex;flex-wrap:wrap;gap:1rem 2.5rem;margin-top:1.5rem}dd{margin:0;font-size:1.5rem;font-variant-numeric:tabular-nums}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}
th,td{text-align:left;vertical-align:top;padding:.5rem .75rem .5rem 0;border-bottom:1px solid var(--line)}
th{font-weight:500}td.number{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
code{font:13px/1.5 ui-monospace,Consolas,monospace;overflow-wrap:anywhere}
.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}.state{white-space:nowrap;font-weight:600}
.note{border:1px solid var(--line);border-left:3px solid var(--warn);padding:.5rem .75rem;margin-top:1rem}
`;

/** Allows exactly the style sheet above and nothing else: no script, image, frame or outside request. */
export const PAGE_POLICY = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(STYLE).digest('base64')}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

export function renderPage(data: PageData): string {
  const total = (states: ChangeState[]) =>
    data.changes.filter(({ state }) => states.includes(state)).reduce((sum, c) => sum + c.monthlySavingUsd, 0);
  const count = (states: ChangeState[]) => data.changes.filter(({ state }) => states.includes(state)).length;
  const tiles: [string, string][] = [
    ['Verified saving, per month', usd(total(['verified']))],
    ['In progress, per month', usd(total(['proposed', 'pr_open', 'merged', 'watching']))],
    ['Open pull requests', String(count(['pr_open', 'revert_open']))],
    ['Being watched', String(count(['watching']))],
  ];
  const newestFirst = [...data.changes].reverse();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>Terratrim: ${escapeHtml(data.repo)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Terratrim</h1>
<p class="soft">${escapeHtml(data.repo)}. ${scanLine(data)}</p>
${data.dryRun ? '<p class="note">Dry run: findings are listed, but no pull request is opened until <code>dryRun</code> is false.</p>' : ''}
${data.unreadable.length > 0 ? `<p class="note">Stored changes that cannot be read: ${data.unreadable.map(escapeHtml).join(', ')}</p>` : ''}
<dl>${tiles.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}</dl>
<h2>Changes</h2>
${
  newestFirst.length === 0
    ? '<p class="soft">None yet.</p>'
    : table(['State', 'Resource', 'Change', 'Per month', 'Pull request', 'Why'], newestFirst.map(changeRow))
}
<h2>Left alone</h2>
${
  data.refusals.length === 0
    ? '<p class="soft">Nothing to report.</p>'
    : table(['Resource', 'Reason', 'Detail'], data.refusals.map(refusalRow))
}
</body>
</html>
`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function scanLine({ lastScanAt, lastScanOk }: PageData): string {
  const last = lastScanAt === null ? 'No scan has finished yet.' : `Last scan ${time(lastScanAt)}.`;
  return lastScanOk === false ? `${last} <span class="bad">The latest attempt failed, see the log.</span>` : last;
}

const time = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function table(head: string[], rows: string[]): string {
  const cells = head.map((title) => `<th scope="col">${escapeHtml(title)}</th>`).join('');
  return `<div class="scroll"><table><thead><tr>${cells}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function changeRow(change: Summary): string {
  const steps = [
    ...new Set(
      change.resources.flatMap(({ changes }) =>
        changes.map(({ attribute, from, to }) => `${attribute}: ${from ?? 'not set'} → ${to}`),
      ),
    ),
  ];
  const pulls = [change.pullRequest, change.revertPullRequest].flatMap((pull) =>
    pull ? [`<a href="${escapeHtml(pull.url)}">#${pull.number}</a>`] : [],
  );
  const lines = (items: string[]) => items.map((item) => `<code>${escapeHtml(item)}</code>`).join('<br>');
  return `<tr><td class="state ${TONE[change.state] ?? ''}">${escapeHtml(change.state.replace('_', ' '))}</td>
<td>${lines(change.resources.map(({ address }) => address))}</td><td>${lines(steps)}</td>
<td class="number">${usd(change.monthlySavingUsd)}</td><td>${pulls.join(', ')}</td><td>${escapeHtml(change.reason ?? '')}</td></tr>`;
}

function refusalRow({ address, code, detail }: Refusal): string {
  return `<tr><td><code>${escapeHtml(address)}</code></td><td>${escapeHtml(code)}</td><td>${escapeHtml(detail)}</td></tr>`;
}

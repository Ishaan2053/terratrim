import { SqliteChangeStore } from '../change/store.js';
import type { MetricName, Refusal } from '../core/types.js';
import { type Change, type ChangeState, TERMINAL_STATES } from '../core/types.js';
import { unifiedDiff } from '../text/diff.js';
import { indent, type Paint, paintDiff, usd, wrap } from '../text/terminal.js';
import { DAY_MS, HOUR_MS, loadShop, SimWorld } from './world.js';

const WIDTH = 100;
const BUSY = 'aws_instance.api';
const GROWTH = 1.6;

export interface DemoResult {
  states: Record<string, ChangeState>;
  verifiedMonthlyUsd: number;
}

/** Plays the whole story on a virtual clock. Only people and the deploy pipeline are scripted, never the engine. */
export async function runDemo(print: (line: string) => void, paint: Paint): Promise<DemoResult> {
  const world = new SimWorld(await loadShop());
  const store = new SqliteChangeStore(':memory:');
  const pending: string[] = [];
  const failures: string[] = [];
  const engine = world.engine(store, {
    onEvent: (event) => {
      if (event.kind === 'error') failures.push(event.message);
      else if (event.kind === 'transition' && event.to !== 'proposed') {
        pending.push(transition(event.to, event.reason, name(store.get(event.changeId)), paint));
      }
    },
  });

  const flush = () => {
    for (const line of pending.splice(0)) print(`  ${stamp(world, paint)}  ${line}`);
    // The engine reports a failed step and carries on. A demo in which something failed must not look fine.
    if (failures[0] !== undefined) throw new Error(failures[0]);
  };
  const say = (line: string) => print(`  ${stamp(world, paint)}  ${line}`);
  const heading = (text: string) => print(`\n${paint('bold', text)}`);
  const advance = async () => {
    await engine.advance();
    flush();
  };
  const busiest = async (metric: MetricName) => {
    const to = world.clock.now();
    const series = await world.account.cloud.metrics(world.resource(BUSY), [metric], { from: to - DAY_MS, to }, 3600);
    return `${Math.round(Math.max(...(series[0]?.points ?? []).map(({ v }) => v)))}%`;
  };

  try {
    print(paint('bold', 'Terratrim demo'));
    print(
      paint('yellow', 'SIMULATED: ') +
        'a pretend AWS account, repository and deploy pipeline on a virtual clock.\n' +
        'The tracing, rules, watch and pull request text are the real code. Prices are AWS list prices.',
    );

    heading(`1. Scan examples/shop: ${world.terraform.resources().length} resources, 21 days of metrics each`);
    await engine.scan();
    flush();
    print(`\n  ${paint('yellow', 'Left alone, with the reason')}`);
    for (const refusal of store.refusals()) print(refusalLines(refusal, paint));

    heading('2. Open a pull request for each finding');
    await engine.advance();
    pending.length = 0;
    flush();
    const changes = store.list();
    for (const change of changes) print(pullRequest(change, world, change.prNumber!, paint));
    const total = changes.reduce((sum, change) => sum + saving(change), 0);
    print(`\n  Estimated total: ${paint('green', `${usd(total)} a month`)} at on-demand list prices`);

    heading('3. People review and merge, and their own pipeline applies');
    world.clock.advance(DAY_MS);
    const before = await busiest('cpu_percent');
    for (const { prNumber } of changes) world.repo.merge(prNumber!);
    say('Someone merges all the pull requests');
    await advance();
    world.clock.advance(HOUR_MS);
    for (const line of world.terraform.apply()) say(`${paint('dim', 'terraform apply')}  ${line}`);
    await advance();

    heading('4. Watch the real load on the smaller sizes');
    const grows = world.clock.now() + 3 * DAY_MS;
    let after = '';
    let peak = '';
    let revertSeen = 0;
    let recovered = Number.POSITIVE_INFINITY;
    const finished = () => store.list().every(({ state }) => TERMINAL_STATES.includes(state));
    while (!finished() || world.clock.now() < recovered) {
      world.clock.advance(HOUR_MS);
      if (world.clock.now() === grows) {
        after = await busiest('cpu_percent');
        world.account.grow(world.resource(BUSY).id, GROWTH);
        say(paint('yellow', `Traffic to ${BUSY} grows by ${Math.round((GROWTH - 1) * 100)}%`));
      }
      if ((world.clock.now() - world.start) % DAY_MS === 0) await engine.scan();
      await advance();

      const revert = store.list({ states: ['revert_open'] })[0];
      if (revert && revertSeen === 0) {
        revertSeen = world.clock.now();
        peak = await busiest('cpu_percent');
        print(`\n${indent(diffOf(world, revert.revertPrNumber!, paint), '    ')}\n`);
      } else if (revert && world.clock.now() === revertSeen + 2 * HOUR_MS) {
        world.repo.merge(revert.revertPrNumber!);
        say('Someone merges the revert');
        for (const line of world.terraform.apply()) say(`${paint('dim', 'terraform apply')}  ${line}`);
        recovered = world.clock.now() + DAY_MS + HOUR_MS;
        await advance();
      }
    }

    heading('5. Result');
    print(`  ${BUSY}, CPU in the busiest hour of the day`);
    const steps = [
      ['before', before],
      ['smaller size', after],
      ['after traffic grew', peak],
      ['after the revert', await busiest('cpu_percent')],
    ];
    for (const [label = '', value = ''] of steps) print(`    ${label.padEnd(20)} ${value.padStart(4)}`);
    print('');
    const finals = store.list();
    for (const change of finals) {
      const good = change.state === 'verified';
      const amount = good ? `saves ${usd(saving(change))} a month` : 'back at its original size';
      print(`  ${paint(good ? 'green' : 'yellow', change.state.padEnd(9))} ${name(change).padEnd(48)} ${amount}`);
    }
    const verified = finals.filter(({ state }) => state === 'verified').reduce((sum, c) => sum + saving(c), 0);
    print(`\n  Verified: ${paint('green', `${usd(verified)} a month`)}. One change did not hold up and was undone.`);
    print(`  ${paint('dim', 'All of this was simulated. To check your own Terraform: terratrim scan --help')}`);
    return {
      states: Object.fromEntries(finals.map((change) => [name(change), change.state])),
      verifiedMonthlyUsd: verified,
    };
  } finally {
    store.close();
  }
}

function stamp(world: SimWorld, paint: Paint): string {
  const elapsed = world.clock.now() - world.start;
  const time = new Date(world.clock.now()).toISOString().slice(11, 16);
  // Days are calendar days, counted from the one the scan ran on.
  const midnight = world.start - (world.start % DAY_MS);
  const day = Math.floor((world.start + elapsed - midnight) / DAY_MS);
  return paint('dim', `Day ${String(day).padStart(2)} ${time}`);
}

function refusalLines({ address, code, detail }: Refusal, paint: Paint): string {
  const pad = ' '.repeat(6);
  return `    ${address} ${paint('dim', `(${code})`)}\n${pad}${wrap(detail, WIDTH, pad)}`;
}

function pullRequest(change: Change, world: SimWorld, number: number, paint: Paint): string {
  const { request } = world.repo.pull(number);
  const trail = change.plan.trail.map(({ file, line, description }) => `${description} (${file}:${line})`);
  return [
    '',
    `  ${paint('cyan', `#${number}`)} ${paint('bold', request.title)}`,
    `     ${paint('dim', wrap(`traced: ${trail.join(' <- ')}`, WIDTH, '     '))}`,
    ...(change.plan.affected.length > 1 ? [`     changes together: ${change.plan.affected.join(', ')}`] : []),
    indent(diffOf(world, number, paint), '    '),
  ].join('\n');
}

function diffOf(world: SimWorld, number: number, paint: Paint): string {
  const diffs = world.repo.changes(number).map(({ path, before, after }) => unifiedDiff(path, before, after));
  return paintDiff(diffs.join('').trimEnd(), paint);
}

function transition(to: ChangeState, reason: string, what: string, paint: Paint): string {
  const colour = to === 'verified' ? 'green' : to === 'regressed' ? 'red' : 'cyan';
  const head = `${paint(colour, to.padEnd(12))} ${what}`;
  // These happen to every change at once, and the state says it all.
  if (to === 'merged' || to === 'watching') return head;
  const pad = ' '.repeat(29);
  const short = reason.startsWith(`${what}: `) ? reason.slice(what.length + 2) : reason;
  return `${head}\n${pad}${wrap(short, WIDTH, pad)}`;
}

function name(change: Change | null): string {
  if (!change) return 'unknown';
  const [first = '', ...others] = change.plan.affected;
  return others.length > 0 ? `${first} +${others.length}` : first;
}

function saving(change: Change): number {
  return change.recommendations.reduce((sum, item) => sum + item.monthlySavingUsd, 0);
}

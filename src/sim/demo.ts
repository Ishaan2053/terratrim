import { NestFactory } from '@nestjs/core';
import { ChangeWorkflow } from '../changes/change-workflow.js';
import { ScanService } from '../changes/scan.service.js';
import { type ChangeState, TERMINAL_STATES } from '../core/lifecycle.js';
import { CHANGE_STORE, type ChangeStore } from '../core/ports.js';
import { DAY_MS, HOUR_MS } from '../core/time.js';
import type { Change, MetricName, Refusal } from '../core/types.js';
import { totalSaving, usd } from '../core/values.js';
import { unifiedDiff } from '../text/diff.js';
import { indent, type Paint, paintDiff, wrap } from '../text/terminal.js';
import { DemoLog, DemoModule } from './demo.module.js';
import { loadShop, SimWorld } from './world.js';

const WIDTH = 100;
const BUSY = 'aws_instance.api';
const GROWTH = 1.6;

export interface DemoResult {
  states: Record<string, ChangeState>;
  verifiedMonthlyUsd: number;
}

/** Plays the whole story on a virtual clock. Only people and the deploy pipeline are scripted, never the workflow. */
export async function runDemo(print: (line: string) => void, paint: Paint, command: string): Promise<DemoResult> {
  const world = new SimWorld(await loadShop());
  const app = await NestFactory.createApplicationContext(DemoModule.forRoot(world), {
    logger: false,
    abortOnError: false,
  });
  const scanner = app.get(ScanService);
  const workflow = app.get(ChangeWorkflow);
  const store = app.get<ChangeStore>(CHANGE_STORE);
  const log = app.get(DemoLog);

  const say = (line: string) => print(`  ${stamp(world, paint)}  ${line}`);
  const heading = (text: string) => print(`\n${paint('bold', text)}`);
  const advance = async () => {
    await workflow.advance();
    for (const { changeId, to, reason } of log.take()) {
      if (to !== 'proposed') say(transition(to, reason, name(store.get(changeId)), paint));
    }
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
    await scanner.scan();
    log.take();
    print(`\n  ${paint('yellow', 'Left alone, with the reason')}`);
    for (const refusal of store.refusals()) print(refusalLines(refusal, paint));

    heading('2. Open a pull request for each finding');
    await workflow.advance();
    log.take();
    const changes = store.list();
    for (const change of changes) print(pullRequest(change, world, change.prNumber!, paint));
    const total = changes.reduce((sum, change) => sum + totalSaving(change.recommendations), 0);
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
      if ((world.clock.now() - world.start) % DAY_MS === 0) await scanner.scan();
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
      const amount = good ? `saves ${usd(totalSaving(change.recommendations))} a month` : 'back at its original size';
      print(`  ${paint(good ? 'green' : 'yellow', change.state.padEnd(9))} ${name(change).padEnd(48)} ${amount}`);
    }
    const verified = finals
      .filter(({ state }) => state === 'verified')
      .reduce((sum, c) => sum + totalSaving(c.recommendations), 0);
    print(`\n  Verified: ${paint('green', `${usd(verified)} a month`)}. One change did not hold up and was undone.`);
    print(`  ${paint('dim', 'All of this was simulated. To check your own Terraform: ')}${command} scan --help`);
    return {
      states: Object.fromEntries(finals.map((change) => [name(change), change.state])),
      verifiedMonthlyUsd: verified,
    };
  } finally {
    await app.close();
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

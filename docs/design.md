# Terratrim design

Terratrim finds oversized AWS resources, opens a pull request that fixes the Terraform that sized them, and after
deployment watches the resource. If health degrades it opens a revert pull request.

## Goals

- Change source, never infrastructure. AWS access is read-only and Terratrim never runs `terraform apply`.
- Refuse when unsure, and say why. A wrong pull request costs more trust than a missed saving.
- Survive a crash at any point without a duplicate pull request or a lost watch.
- Run as one process with no other services: Node and a SQLite file.

## Non-goals

Other clouds, Kubernetes, reserved instances and savings plans, automatic merging, a large dashboard, multi-tenancy.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| Comment on pull requests with cost estimates | Crowded, and only sees changes people already make | No |
| Resize through the AWS API | Fast, but creates drift that the next apply undoes | No |
| Edit the Terraform and verify after deployment | Needs source tracing and a durable workflow | Chosen |

## Tracing rules

1. Start at the resource block for a state address and follow the attribute: literal, `var.x`, `local.x`, module arguments.
   `(x)` and `"${x}"` are read as `x`, which is how Terraform evaluates them. Fixed steps such as `.web`, `["web"]` and `[each.key]`
   lead into object literals, and `each.value` into the one in `for_each`. Each instance, also of a module, uses the keys in its
   own address, so it ends at the literal in its own entry, or at what that entry refers to. A map with a computed key, or with the
   wanted key missing or twice, is refused.
2. Variable precedence in the root module follows Terraform: `terraform.tfvars`, then `*.auto.tfvars` in name order, then
   explicitly configured var files, then the default. A configured var file is looked up from the repository root first,
   then from the root module.
3. Every other expression is refused: conditionals, calls, templates with any other text, lists, sets, any other
   index, `count.index`, data sources.
4. The value found in source must equal the value in state. Otherwise it is drift, and refused.
5. The edit location is then searched in reverse. Every managed resource whose value flows from it must have the same
   recommendation. Any other use of the same variable or local that cannot be followed is a refusal. So is reading the resource
   as a whole, except where only another attribute is picked from it, as in `[for i in aws_instance.web : i.id]`. That is also
   recognised through `values`, `concat`, `merge`, `tolist` and lists of instances, in template loops, and for a comparison with
   `null`. Every other use of the whole resource counts as reading the size.
   Of a map, only the edited entry counts. A use that certainly reads another key does not matter, a use of the whole map does.
   For `[each.key]` the keys are certain if `for_each` is an object literal with fixed keys or `toset` of plain strings.
   Attributes that change along with the size, such as `public_ip`, count as the size.
6. Nothing we do not track may use the edited place: other root modules that reach it through any chain of local modules or through
   the repository's own URL, Terragrunt and Terraform Stacks, other roots that could share a var file outside our root, and symbolic links
   that lead to it. A module source that is not plain text could be any module, so it blocks edits in all but the root. Another root
   below ours that could load a configured var file is only a caveat.
   Some things react to an edit without reading the value, and are refused too:
   - Data sources that Terraform would only read during the apply: those that refer to the resource, or wait for it through a
     `depends_on` of their own or of a module around them. What uses them could be replaced. Any resource may use any provider of
     its module or of those above, so what a provider refers to counts as well.
   - An `action_trigger` of the resource that runs on updates.
   - `filesha1`, `fileset` and similar functions, and the files of `archive_file` and `local_file`, if they may read the edited file. A
     path that is computed counts if any string in the repository ends in `.tf` or `.tfvars`.
7. Files that exist but could not be read are known to the tracer (`FileSet.unread`), and what depends on them is refused. A linked
   file is read if its target is in the repository, but never edited through the link. Linked directories are not followed.
8. After editing, the new files are parsed and traced again. The result must be the target value and nothing else may differ.

The entries of one map are often on neighbouring lines. Each still gets a pull request of its own, so that it can be watched and
reverted alone. They are opened one after the other, see *Neighbouring edits* under [Durable workflow](#durable-workflow).

## Safety rules

- A smaller EC2 size needs a memory metric (CloudWatch agent), because CPU alone cannot justify one. A newer generation of the
  same size does not, because its memory stays the same.
- At least 14 days of data covering 90% of the periods, all measured on the current size and, for volumes, at the current
  performance. `ResourceEvaluator` combines our own record of deployments with what AWS can tell about resizes.
  [rules.md](rules.md) says how far that reaches.
- One change to a resource at a time: either one size down in the same family, or the same size in a newer family from a short list
  of pairs. The next change waits until the last one is finished, so a regression has one cause.
- Burstable, autoscaled and local-storage instances are refused.
- Root volumes are changed inside `root_block_device`. `ebs_block_device` is left alone, because changing it replaces the instance.
- Utilisation is expected to rise after a downsize. The watch compares against the *projection*, not the old baseline.
- gp3 volumes always get an explicit `iops` and `throughput`. The AWS provider otherwise sends the gp2 IOPS from state, which gp3 may
  reject or charge for, and AWS may bill the throughput gp2 had. This comes from the provider source and the AWS guide, not from a real apply.
- A resource that could not be examined is refused as `evaluation-failed`, apart from those with too little data.
- Missing data is never read as healthy: a gap of more than an hour starts the watch again, and without a full watch before the
  deadline the change ends as `inconclusive`, not `verified`.

## Durable workflow

SQLite holds each change and its state. External effects are idempotent by construction: the change id is a hash of its
content, the branch name derives from what is stored, and opening a pull request first looks for one on that branch. A crash
between an effect and its record is repaired by repeating the effect. An expiring lease stops two processes from ticking at
once.

```mermaid
stateDiagram-v2
  [*] --> proposed: scan
  proposed --> proposed: source moved, planned again
  proposed --> [*]: no longer holds, and no pull request exists
  proposed --> pr_open
  pr_open --> merged
  pr_open --> closed
  closed --> pr_open: reopened
  closed --> merged: reopened and merged
  merged --> watching: live everywhere, or somewhere at the deadline
  merged --> regressed: live somewhere, and unhealthy
  merged --> stalled: live nowhere at the deadline
  merged --> reverted: rolled back by hand
  merged --> superseded: resized by someone else
  watching --> verified
  watching --> inconclusive: not enough data by the deadline
  watching --> reverted: rolled back by hand
  watching --> superseded: resized by someone else, or gone
  watching --> regressed
  regressed --> revert_open
  regressed --> reverted: old size already restored
  regressed --> superseded
  revert_open --> reverted
  revert_open --> revert_closed
  revert_closed --> revert_open: reopened
  revert_closed --> reverted: reopened and merged
```

`src/core/lifecycle.ts` is the source of this table, and the store rejects any other move.

A regressed change normally ends through its revert pull request. If a person has already restored the source it ends as
`reverted`, and if someone has chosen another size by hand it ends as `superseded`. Otherwise it stays `regressed`, with a
note, until somebody acts. The revert names resources that started to use the same value after the merge, because merging it
resizes them too. If they cannot be traced it says that instead, and is opened all the same.

**Changes to several resources.** The `deployments` table holds, for each resource (its address, region and id when the change was
proposed, because workspaces share addresses), when it was first seen at the new size and
since when the current instance has run at it. So each resource has a watch of its own:

- While an apply has reached only some resources, those are watched already. At the deploy deadline the watch goes on for them
  alone. The reason of the change names the others, and so does the verdict.
- A resource that is removed, resized or rolled back leaves the watch. The change goes on for the rest, and ends when none is left.
- If all that is left was rolled back to the original size, the change ends as `reverted`.
- A size that was closed, reverted or rolled back counts as rejected for that resource and is not proposed again. For one rolled
  back resource of several this holds however the change ends. Attributes that a change only adds, such as the IOPS of a gp3
  volume, do not make it a different proposal. Nor do other figures where a change only lowers figures.
- A resource that AWS does not know is not given up at once, because Terraform may be replacing it. It counts as gone after six
  hours if the state does not list it either, and at the watch deadline in any case. The replacement starts a new watch, which
  ends no later than the deadline of the first.

**Closed pull requests.** `closed` and `revert_closed` are finished: their resources are free for other proposals. The pull request
is still read for 30 days, and if people reopen it the change goes on, unless a newer change covers the same resources.

**Attempts that failed.** If opening a pull request fails and the proposal then stops being valid, Terratrim asks the forge whether
that branch has a pull request. If it has, the change becomes `pr_open` with a reason that says it is out of date. If not, the
change is dropped and its place under `maxOpenPrs` is free again.

**Neighbouring edits.** Git reports a conflict between edits on the same or adjacent lines, and none if one unchanged line lies
between them. So a proposal is not opened while it is that close to a pull request of ours. It stays `proposed`, its reason names the
change it waits for, and once that is merged or closed it is planned again if the source has moved.

- It waits for changes in `pr_open`, `regressed` and `revert_open`, and for proposals whose attempt may have left a pull request. Its
  own attempt is always finished first.
- Line numbers belong to the commit a change was planned from, so both edits are looked up in the current source, by their text and
  the blocks around them. If one cannot be found, the proposal does not wait: a pull request whose lines have changed since needs a
  person anyway.
- A waiting proposal takes no place under `maxOpenPrs`. Others open meanwhile, so it may have to wait for a place afterwards, and
  its reason then says so.
- A revert never waits. If it opens next to an open pull request, or if people reopen a closed one there, the one that is merged
  second has to be rebased by hand. The same goes for edits by other people.

Metrics that cannot be read before the watch deadline are retried on every tick. After it, one more failure ends the change as
`inconclusive`.

The store keeps one repository per database: change ids do not include the repository name.

**Branches that cannot be used.** A crash can leave a branch without a pull request. If the base then changes the same file,
the branch no longer matches the new plan. Terratrim never force-pushes or deletes, so it gives the branch up:

1. The forge finds no pull request for the branch in any state, looks again for a few seconds because GitHub's list can lag,
   and only then rejects with `BranchUnusableError`.
2. The store counts the abandoned branch and forgets the attempt, in one transaction.
3. The next tick asks for `terratrim/<id>-2`, then `-3`, and so on. Reverts do the same with `terratrim/<id>-revert`.

A crash before step 2 repeats step 1. A crash after it finds the new name in the database. The count starts again at zero in the
next state. A second pull request would need a process that hangs for longer than the lease between creating the branch and the
pull request, while the base changes and another process takes over.

## Architecture

One NestJS process. Nest composes everything, in `serve`, `scan`, `demo` and the tests alike; there is no second, hand-wired
object graph.

```mermaid
flowchart TD
  App[AppModule] --> Http[HttpModule]
  App --> Jobs[JobsModule]
  App --> Changes[ChangesModule]
  Http --> Jobs
  Http --> Persistence
  Jobs --> Changes
  Jobs --> Notifications[NotificationsModule]
  Notifications --> Persistence
  Changes --> Analysis[AnalysisModule]
  Changes --> Events[EventsModule]
  Changes -. CLOUD .-> Aws[AwsModule]
  Changes -. FORGE .-> GitHub[GitHubModule]
  Changes -. STATE_SOURCE .-> Terraform[TerraformModule]
  Changes -. CHANGE_STORE .-> Persistence[PersistenceModule]
  Analysis --> Catalog[CatalogModule]
  App --> Global[ConfigurationModule and ClockModule, global]
```

Dotted lines are ports. `ChangesModule` does not know the modules behind them: whoever registers it passes them as `imports`.

| Root module | CLOUD | FORGE | STATE_SOURCE | CHANGE_STORE |
|---|---|---|---|---|
| `AppModule` (`serve`) | `AwsModule` | `GitHubModule` | `TerraformModule` | SQLite file |
| `ScanModule` (`scan`, `explain`) | `AwsModule` | `LocalForgeModule` | `TerraformModule` | in memory |
| `DemoModule` (`demo`) | `SimulationModule` | `SimulationModule` | `SimulationModule` | in memory |
| `test/support/workflow.ts` | `overrideProvider` | `overrideProvider` | `overrideProvider` | `overrideProvider` |

### The workflow

- `ScanService` looks for savings and records proposals.
- `ChangeWorkflow` gives each unfinished change to the handler of its state. A handler that throws is reported, and the others
  carry on.
- `WorkflowLease` queues runs in this process and keeps other processes out. `renew()` comes before every effect that must not
  happen twice.
- `PlacementService` compares live sizes with the change and keeps the `deployments` table. `HealthService` judges the metrics of
  what is deployed.
- `ChangeRecorder` moves changes: first the store, then the event.
- `NeighbourService` finds the open pull request that a proposal has to wait for.
- `PullRequestService` is the only caller of `ensurePullRequest`.

`scan` runs `ScanService` once and reports what it stored. `explain` does the same and then repeats the steps of the scan for one
resource, to show what the measurements alone would support and how far its size can be traced.

### Events

`ChangeTransitioned`, `WorkflowNotice` and `WorkflowFailure` go out through `@nestjs/event-emitter`. They only notify: the
database is the record, no state change depends on a listener, and a listener that throws is logged and ignored. `serve` logs
them, `scan` collects failures for its report, `demo` prints them.

### Notifications

An event that is lost with the process cannot promise a message, so the webhook does not listen to events. It has an outbox:

1. `SqliteChangeStore.transition` writes the move and a row in `notifications` in one transaction, if the store was told to
   announce that state. `ChangeStore` does not mention it; the delivery sees the table through its own port, `NOTIFICATION_OUTBOX`.
2. The `notify` job claims the oldest row that is due, which counts an attempt and hides the row for a minute, longer than an attempt
   can take. So two processes do not send the same row at once, and a process that dies leaves it to be tried again.
3. The row is deleted after a 2xx answer. A crash in between sends it again under the same id: delivery is at least once.
4. A failure postpones the row, twice as long each time, and ends the run, because there is only one receiver. After 12 attempts the
   row is marked as given up. It stays in the table, so the metric survives a restart.

The message is composed when it is sent, but only from the stored event and from fields that no longer change, so every attempt says
the same. A format is one `WebhookFormat` in `src/notifications/formats`. `WebhookClient` signs and posts. Its errors carry only a
status or an error code, because those of `fetch` can name the host or the URL.

`AppModule` leaves both the outbox and the job off without a webhook and in a dry run. `scan` and `demo` never have them.

### Configuration

`loadConfig` puts flags over environment over `terratrim.json` over defaults, and reports every mistake with its source and
without its value. This happens before Nest is loaded. We do not use `@nestjs/config`: that order and those messages would still
have to be our own code, and its `ConfigService` would open the whole environment, tokens included, to every provider.

### HTTP

- `HttpModule` provides the filter, guards, validation pipe and serializer for the whole application. `configureHttp` adds what must
  run before the routes of Nest and also cover `/docs`: request ids, the access log and security headers.
- One Zod schema per answer, given to `@Returns`, documents it in OpenAPI and removes every field it does not name. Inputs use the
  same schemas through `StandardSchemaValidationPipe`.
- `HostGuard` runs before `ApiTokenGuard`. `ApiTokenGuard` and `ScansController` are only registered when there is a token.
- `/changes` pages by position and not by offset, so changes that move or disappear meanwhile do not shift the pages.
- `/events` keeps nothing for later, and Nest drops a client that lets 256 KiB wait. The streams end in
  `beforeApplicationShutdown`: after the jobs, before the server closes.
- Causes of failed evaluations stay in the log. `/refusals`, `/events`, the status page and the health checks only say that
  something failed. One exception: the reason of a change that ended as `inconclusive` because its metrics could not be read quotes
  the last error.
- The status page has no script. It is safe to show text from other people's repositories, and works everywhere.

### Start-up and shutdown

- `CostRuleRegistry` and `StateHandlerRegistry` check for missing and conflicting entries in `onModuleInit`, so a gap stops the
  process.
- Event listeners are registered in `onApplicationBootstrap`. Nest calls the deepest modules first, so that happens before
  `JobsService` starts the first jobs in the same phase.
- A run that finds the lease taken, for example by a process that was killed, counts as neither success nor failure and is tried
  again a minute later. `/readyz` stays at 503 until a scan has really run, and goes back to 503 if a job runs for more than an hour.
- Nest starts the jobs before it binds the port, so `serve` closes the application if that fails.
- `scan`, `advance` and `notify` run one at a time; one that comes due while another runs waits for it. On shutdown the running job gets
  ten seconds in `onModuleDestroy`, the first phase. The database closes in `onApplicationShutdown`, the last one, after the HTTP
  server. Being on different phases, they do not depend on how Nest orders providers within one. Being killed is safe too.
- Nest and the AWS SDK are loaded with `import()`, so help and configuration mistakes do not wait for them.

### Adding a cost rule

1. Add the kind to `RESOURCE_KINDS` in `src/core/types.ts`, and teach `src/terraform/state.ts`, `src/aws/cloud.ts` and the zod
   schemas in the store about it.
   A rule for a kind that already exists does not need this step. A new metric needs an entry in `METRIC_NAMES` in
   `src/core/types.ts`. The compiler then asks for its label in the pull request, but not for its source: that goes in `METRIC_SPECS`
   in `src/aws/cloud.ts`.
2. Write a class in `src/analysis/rules`. Name every metric it reads or guards; nothing else is fetched. Throw `Refused` to leave
   a resource alone. A second rule for a kind needs its own `order`; the largest saving wins, and `order` settles ties.

   ```ts
   @Injectable()
   @CostRuleFor({ kind: 'elasticache' })
   export class ElastiCacheRule implements CostRule {
     readonly metrics: readonly MetricName[] = ['cpu_percent'];
     constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}
     evaluate(input: CostRuleInput): Proposal { ... }
   }
   ```
3. List it in the providers of `AnalysisModule`. The registry finds it by its decorator.
4. Describe its limits and sources in [rules.md](rules.md).

### Adding a state

1. Add it and its exits to `LIFECYCLE` in `src/core/lifecycle.ts`.
2. If it has exits, write a class in `src/changes/handlers` with `@HandlesState('...')` that implements `StateHandler`, and list it
   in `ChangesModule`. Without one the process does not start.
3. `handle` runs on every tick until the change moves, also after a crash halfway. Make each effect safe to repeat, open pull
   requests only through `PullRequestService`, and move only through `ChangeRecorder`.
4. Add the state to the crash scenarios in `test/changes`.

## Module map

`test/architecture.test.ts` checks that there are no circular imports and that the pure parts stay free of Nest.

| Path | Holds | Nest |
|---|---|---|
| `src/core` | types, ports and their tokens, the lifecycle table, small shared helpers | no |
| `src/hcl` | `parseHcl` | no |
| `src/terraform` | `parseState`, `planEdits`, `checkRootModule`, `findConsumers`, `applyEdits`, `planRevert`, `resolveAttribute`, all pure; state sources | module only |
| `src/analysis` | rules, their registry, `CostAnalysisService`; `judge` is pure | yes |
| `src/changes` | the workflow; pull request texts are pure | yes |
| `src/events` | event classes, `DomainEvents`, the logging listener | yes |
| `src/notifications` | the delivery job, message formats, the webhook client | yes |
| `src/persistence` | `SqliteChangeStore` and its outbox | module and shutdown hook |
| `src/aws` | `AwsCloud`, the size and price catalog | modules only |
| `src/github`, `src/local` | `GitHubForge`; `LocalForge`, read-only over a directory | modules only |
| `src/configuration`, `src/clock` | settings, credentials, time | modules only |
| `src/jobs`, `src/http` | the schedule; status page, API, events, health and metrics | yes |
| `src/text` | diffs, three-way merge, terminal output | no |
| `src/sim` | simulated account, repository, pipeline and clock; the demo | demo only |
| `src/app`, `src/cli` | `AppModule` and `serve`; the command line, `scan` and `explain` | yes |

## Simulation

`src/sim` stands in for the world around the workflow: an AWS account, a repository, a deploy pipeline and a clock. The workflow
gets the same ports as in production and nothing else. Load is defined in absolute units (busy cores, GiB), so a smaller
instance shows higher percentages because it is smaller, not because a script says so. The pretend `terraform apply` reads
the merged source through the real parser and tracer.

It cannot show that real CloudWatch data, provider behaviour or GitHub responses match our assumptions. Four tests go further:

- `test/terraform/oracle.test.ts` compares the tracer and its edits with what Terraform and the AWS provider plan for new resources.
- `test/terraform/updates.test.ts` does the same for resources that exist. It makes up a state from what Terraform plans to create, checks
  that Terraform then plans nothing, and plans each edit. Only the resources we name may change, in place, and only in what we list. The one
  addition is `public_ip` and `public_dns` of a resized instance. It also forces edits that rules 5 and 6 and `ignore_changes` refuse, to
  show that Terraform would really do something else. Not shown that way:
  - `cpu_options`, which only change after the apply. An instance that sets them is refused, because the new type may not have them;
  - data sources that find the resource by a filter or a fixed id. They show the new size only in the plan after the apply, and
    Terratrim does not notice them;
  - callers outside the root module: other roots, the repository's own URL, Terragrunt and Terraform Stacks;
  - a var file that is read as a file, and modules that cannot be read;
  - drift, and whether AWS accepts the change, because nothing is applied.
- `test/e2e` runs the built `serve` as real processes, against fake servers for AWS, GitHub and the webhook, and kills them at chosen
  and unplanned moments.
- `test/live` runs the same `serve` against GitHub.com, with AWS still fake, from a finding to the merged revert. It covers the three ways
  to merge, and kills the process just before and just after GitHub creates a pull request. It needs a token and a private repository, so
  CI does not run it.

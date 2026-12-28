# Terratrim

[![CI](https://github.com/Ishaan2053/terratrim/actions/workflows/ci.yml/badge.svg)](https://github.com/Ishaan2053/terratrim/actions/workflows/ci.yml)

Terratrim finds oversized AWS resources, opens a pull request that fixes the Terraform that sized them, and opens a revert pull
request if their health degrades after you deploy.

It covers EC2 instances, RDS databases and EBS volumes. It only reads from AWS and never runs `terraform apply`. This is the demo,
shortened:

```text
2. Open a pull request for each finding

  #2 Resize aws_instance.api to c6i.2xlarge (saves about $248.20/month)
     traced: aws_instance.api.instance_type (main.tf:39) <- local.api_size (locals.tf:3)
    -  api_size = "c6i.4xlarge"
    +  api_size = "c6i.2xlarge"

4. Watch the real load on the smaller sizes
  Day  4 10:00  Traffic to aws_instance.api grows by 60%
  Day  4 13:00  regressed    aws_instance.api
                             cpu_percent stayed above 64 for 3 consecutive datapoints (worst 88.49)
  Day  4 14:00  revert_open  aws_instance.api
                             Opened revert pull request #5

5. Result
  verified  aws_db_instance.orders                           saves $327.77 a month
  reverted  aws_instance.api                                 back at its original size
```

## Quick start

You need Node 24 or later. The demo needs no AWS account, GitHub token or Terraform: it runs the real workflow over a simulated
account, repository and clock. Clone the repository and run in it:

```sh
npm ci
npm run demo
```

## How it works

1. **Scan.** Read Terraform state, then at least 14 days of CloudWatch metrics for each resource. A rule proposes a cheaper size only
   if the observed load fits it with room to spare.
2. **Trace.** Follow the attribute through variables, locals, maps, `for_each` and local modules to the literal that sets it, and edit
   that. In a map, only the entry of that instance changes.
3. **Propose.** Open a pull request with the evidence, the estimated saving and what to check before merging.
4. **Watch.** You merge, and your own pipeline applies. Terratrim sees the new size live and compares the metrics with limits set
   beforehand, for a week by default.
5. **Decide.** The change ends as `verified`, or a revert pull request is opened. With too little data it ends as `inconclusive`.

```mermaid
flowchart LR
  State[Terraform state] --> Scan
  Metrics[CloudWatch] --> Scan
  Scan --> Trace[Trace to source] --> PR[Pull request]
  PR -->|you merge and apply| Watch
  Metrics --> Watch
  Watch -->|healthy| Verified
  Watch -->|degraded| Revert[Revert pull request]
  Watch -->|too little data| Inconclusive
```

Progress is stored in SQLite, so a restart continues where it stopped without opening a pull request twice.

## What it refuses

A wrong pull request costs more trust than a missed saving, so Terratrim leaves a resource alone when it is not sure and reports why.
Common reasons:

| Reason | Why |
|---|---|
| No memory metric on EC2 | CPU alone cannot justify less memory. Install the CloudWatch agent. Windows is not supported yet |
| Less than 14 days of data, or gaps | The busy hours could be missing |
| Burstable, autoscaled or local-disk instances | Their size means something else, or something else manages it |
| The value comes from a conditional, a function call such as `lookup()`, a list or a data source | There is no single literal that is safe to edit |
| The same value also sizes a resource that should not change | Editing it would change both |
| Something else would react to the edit: a data source, an action, a hash of the file, another configuration | The plan would hold more than the resize |
| Source and state disagree, or `ignore_changes` covers it | The edit would not do what it says |

[docs/rules.md](docs/rules.md) lists every rule, limit and refusal code. To opt a resource out, tag it `terratrim:ignore = "true"`.

## Running it for real

**1. Give it read access to AWS.** [docs/iam-policy.json](docs/iam-policy.json) is the whole policy. Put in your state bucket and key.
Credentials are found the way the AWS SDK usually does.

**2. Scan a local checkout.** This needs no GitHub access and changes nothing. Try it from your Terraform repository:

```sh
npm run build   # once, in the terratrim directory
node /path/to/terratrim/dist/main.js scan --state s3://my-bucket/shop/terraform.tfstate
```

If you pass `-var-file` to Terraform, pass the same files with `--var-file`. `--state` also takes a file, `--root` names a root module in a
subdirectory, and `--help` lists the rest. With another backend, run `terraform state pull > terraform.tfstate` first; the file holds
secrets, so do not commit it.

To see why one resource would or would not be changed, with the measurements and where in the source its size is set:

```sh
node /path/to/terratrim/dist/main.js explain aws_instance.ci --state s3://my-bucket/shop/terraform.tfstate
```

`npm link` in the terratrim directory is optional. It gives you a `terratrim` command to use instead of `node .../dist/main.js`.

**3. Run the service as a dry run**, which is the default. It lists findings on <http://127.0.0.1:3000> and opens nothing.

```sh
export TERRATRIM_REPO=owner/name
export TERRATRIM_STATE=s3://my-bucket/shop/terraform.tfstate
export GITHUB_TOKEN=...
node dist/main.js serve
```

The token needs **Contents** and **Pull requests** on that one repository. A dry run only reads; step 4 needs both read and write.
A GitHub App works too. Protect your base branch with required reviews.

**4. Turn the dry run off** with `TERRATRIM_DRY_RUN=false` when you agree with the findings. At most three pull requests are open at
once, reverts not counted. Edits on the same or adjacent lines, such as two entries of one map, are opened one after the other. The
status page says what each finding waits for.

To hear about regressions and reverts, set `TERRATRIM_WEBHOOK_URL`. It takes signed JSON or
[Slack messages](docs/configuration.md#notifications).

Without `TERRATRIM_API_TOKEN` there is no login, so keep the service on `127.0.0.1`.
[docs/configuration.md](docs/configuration.md) has every setting, the HTTP API and its security. There is also a
[Dockerfile](Dockerfile) and a [compose.yaml](compose.yaml). CI builds the image and starts both.

![The status page, with simulated data](docs/images/page-light.png)

## Architecture

One NestJS process. `ChangesModule` holds the workflow and depends only on ports: `CLOUD`, `FORGE`, `STATE_SOURCE` and `CHANGE_STORE`.
`serve`, `scan` and `demo` have three root modules that import it with different adapters behind those ports, so the demo and the
tests run the same workflow as production. `explain` uses the module of `scan`. Cost rules and state handlers are providers with a
decorator. Registries find them through Nest's `DiscoveryService` and stop start-up if one is missing or two conflict.

Adding a rule takes one class. This one suggests the AMD twin of an `m6i` instance:

```ts
@Injectable()
@CostRuleFor({ kind: 'ec2', order: 2 })
export class Ec2AmdRule implements CostRule {
  readonly metrics: readonly MetricName[] = ['cpu_percent'];

  constructor(@Inject(CATALOG) private readonly catalog: Catalog) {}

  evaluate(input: CostRuleInput): Proposal {
    const from = text(input.resource, 'instance_type') ?? '';
    const to = from.replace(/^m6i\./, 'm6a.');
    const [current, target] = [this.catalog.ec2(from), this.catalog.ec2(to)];
    if (from === to || !current || !target) throw new Refused('already-right-sized', 'Not an m6i instance');

    const cpu = projectCpu(input, current, target); // refuses if the load does not fit
    return {
      changes: [{ attribute: 'instance_type', from, to }],
      monthlySavingUsd: instanceSaving(this.catalog, input.resource, from, to),
      evidence: [cpu.evidence],
      caveats: [LIST_PRICE_CAVEAT],
      guards: [percentGuard('cpu_percent', cpu.peak)], // what the watch checks after deployment
    };
  }
}
```

List it in the providers of `AnalysisModule`, and it takes part in scans, pull requests and watches. A real one should also check the
network, as `Ec2GenerationRule` does. [docs/design.md](docs/design.md) explains the modules, the workflow and its crash safety.

## Limits

- **It has never run against a live AWS account.** It is tested with a simulated account, the real AWS SDK against a fake AWS server,
  and a fake GitHub API. CI also compares its edits with what Terraform plans, for new resources and for existing ones with a made-up
  state, which does not contact AWS either. Nothing is applied. Drift is covered only by our own tests.
- On GitHub.com, a test that we run by hand opens and merges real pull requests and their reverts, with a personal token. A GitHub App,
  GitHub Enterprise Server and Slack were only tried against fakes.
- Savings are estimates at on-demand list prices for Linux. Reserved Instances, Savings Plans and discounts are not considered.
- `verified` means that health held up for the watch period. Nobody has checked a bill.
- Prices cover four regions: `us-east-1`, `us-west-2`, `eu-west-1` and `ap-south-1`. Elsewhere it refuses.
- One repository and one root module per process and database. `state` must list every state and workspace of that root module, because an
  edit reaches all of them.
- Terragrunt and Terraform Stacks are not supported. Terratrim only notices the modules they use, and does not edit those.

## Development

```sh
npm test            # builds, then runs all tests; those that need Go or Terraform are skipped without
npm run typecheck
npm run lint
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the other checks, [SECURITY.md](SECURITY.md) how to report a vulnerability.

## Licence

[MIT](LICENSE)

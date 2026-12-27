# Configuration

`terratrim serve`, `scan` and `explain` read `terratrim.json` from the current directory, or the file named by
`TERRATRIM_CONFIG`. Environment variables win over the file, and command-line options win over both. Lists in environment
variables are separated by commas.

| Setting | Variable | Default | Meaning |
|---|---|---|---|
| `repo` | `TERRATRIM_REPO` | required for `serve` | GitHub repository, as `owner/name` |
| `state` | `TERRATRIM_STATE` | required | Terraform state files or `s3://bucket/key` locations. List every state and workspace of the root module, see below |
| `baseBranch` | `TERRATRIM_BASE_BRANCH` | `main` | Branch that pull requests target |
| `githubUrl` | `TERRATRIM_GITHUB_URL` | GitHub.com | API root of GitHub Enterprise Server, ending in `/api/v3`. Credentials in it are rejected |
| `rootDir` | `TERRATRIM_ROOT_DIR` | `.` | Root module, relative to the repository. A scan fails if it has no Terraform files |
| `varFiles` | `TERRATRIM_VAR_FILES` | none | Extra `.tfvars` files, in the order you pass them to Terraform. A scan fails if one is missing |
| `region` | `TERRATRIM_REGION` | `AWS_REGION`, then `us-east-1` | Used when the state names no region |
| `dryRun` | `TERRATRIM_DRY_RUN` | `true` | Lists findings and opens nothing |
| `maxOpenPrs` | `TERRATRIM_MAX_OPEN_PRS` | `3` | Pull requests open at once. Reverts are not limited |
| `minMonthlySavingUsd` | `TERRATRIM_MIN_MONTHLY_SAVING_USD` | `5` | Smaller savings are ignored, also those found before the setting was raised |
| `lookbackDays` | `TERRATRIM_LOOKBACK_DAYS` | `21` | History to judge by, 14 to 62 |
| `periodSeconds` | `TERRATRIM_PERIOD_SECONDS` | `300` | Metric resolution, a multiple of 300 |
| `soakHours` | `TERRATRIM_SOAK_HOURS` | `168` | How long a change is watched before it counts as verified |
| `watchDeadlineHours` | `TERRATRIM_WATCH_DEADLINE_HOURS` | `336` | After this, missing or unreadable data ends the watch as inconclusive |
| `deployDeadlineHours` | `TERRATRIM_DEPLOY_DEADLINE_HOURS` | `336` | After this, a merged change is given up where it was not applied, and watched where it was |
| `scanIntervalMinutes` | `TERRATRIM_SCAN_INTERVAL_MINUTES` | `1440` | How often to look for savings |
| `advanceIntervalMinutes` | `TERRATRIM_ADVANCE_INTERVAL_MINUTES` | `5` | How often to check pull requests, deployments and watches |
| `database` | `TERRATRIM_DATABASE` | `terratrim.db` | SQLite file. Use one per repository |
| `host` | `TERRATRIM_HOST` | `127.0.0.1` | Address to listen on |
| `port` | `TERRATRIM_PORT` | `3000` | Port to listen on |
| `allowedHosts` | `TERRATRIM_ALLOWED_HOSTS` | none | Names that requests may use for this server, besides `localhost`, `host` and IP addresses |

## One root module, several environments

If the same root module is deployed more than once, with workspaces or with a var file per environment, `state` must list the state
of each deployment. An edit in a `.tf` file reaches all of them, and so does one in `terraform.tfvars`, in `*.auto.tfvars` or in a common var file,
unless an environment sets the variable itself. Terratrim can only check the resources it knows. When it sees `.tfvars` files that set
variables of the root module but are not in `varFiles`, it says so in the scan and in the pull request. It takes the last of several
`varFiles`, or the only one, for the file of the environment, and gives no such warning for edits there.
Workspaces without such files leave no trace that it could warn about.

## What is read from the repository

Every `.tf`, `.tofu` and `.tfvars` file and their `.json` forms, also outside `rootDir`, to notice modules that others share.

- A file over 1 MiB or not in UTF-8 is skipped. Only what depends on it is refused: its module, the variables it may set, and edits
  in shared modules that it may call.
- A linked file is read if its target is in the repository, but not edited. Linked directories are not followed.
- With more than 2,000 such files the scan fails. On GitHub the same holds for 32 MiB in total and for 2,000 symbolic links.

## Credentials

They are read from the environment only. A credential in `terratrim.json` is rejected.

- **GitHub:** `GITHUB_TOKEN`, or `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY_FILE` (or
  `GITHUB_APP_PRIVATE_KEY`). It needs to read and write repository contents and pull requests.
- **API token, optional:** `TERRATRIM_API_TOKEN`, at least 32 characters. See [HTTP](#http).
- **AWS:** the usual SDK sources. [iam-policy.json](iam-policy.json) lists every permission, all of them read-only. Replace
  the bucket and key. State encrypted with your own KMS key also needs `kms:Decrypt` on that key. State in local files needs
  no S3 permission.

## HTTP

| Path | Content |
|---|---|
| `/` | Status page. It reloads every minute; `/?refresh=off` does not |
| `/changes` | Changes, oldest first. `state=watching` filters, `limit` sets the page size, `cursor` takes the `nextCursor` of the page before |
| `/changes/:id` | One change with its evidence and history |
| `/refusals` | Resources left alone, with the reason. The cause of a failed evaluation is only in the log |
| `/events` | Server-Sent Events: changes that move, notices and failures. Missed events are not repeated |
| `POST /scans` | Requests a scan and answers 202, or 503 while the process is shutting down. Only exists when there is an API token |
| `/metrics` | Prometheus metrics. Alert on `terratrim_job_runs_total{result="failure"}` and `terratrim_job_failed_items_total` |
| `/healthz` | The process is up |
| `/readyz` | The database answers, the latest scan worked and no job has been running for more than an hour. A scan in which no resource could be evaluated did not work |
| `/docs`, `/docs/openapi.json` | API documentation |

Errors are `application/problem+json` ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)). Every answer has an `X-Request-Id`
that is also in the log.

**Without an API token there is no login.** Everything is read-only then, but it shows resource names, sizes and costs. That is
why Terratrim listens on `127.0.0.1` by default. Before you change `host`, set a token or put it behind something that
authenticates people.

With `TERRATRIM_API_TOKEN` set, everything but the two health checks and `/docs` needs `Authorization: Bearer <token>`. For
reading, a browser may also send the token as the password of its login dialog, with any user name. Terratrim speaks plain HTTP,
so use TLS in front of it on any network you do not trust.

Requests under a host name that is not allowed get a 421. This stops web sites from reading the API through a visitor's browser
(DNS rebinding). Behind a proxy or in a cluster, add the name that clients use to `allowedHosts`.

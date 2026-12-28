# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Values written as `"${var.size}"` or `(var.size)` are followed. Before, they and everything that shared the value were refused.
- Sizes in maps are followed: `local.sizes.web`, `local.sizes[each.key]` and `each.value.type`, for resources and modules with
  `for_each`. An instance whose entry holds its own literal is changed alone. Entries that refer to one shared value change together.

### Changed

- Pull requests that edit the same or adjacent lines, such as two entries of one map, are opened one after the other. Before, merging
  one left the others with a conflict. The status page and the API say what a proposal waits for, a neighbour or the
  limit, and one that waits for a neighbour takes no place under `maxOpenPrs`.

### Fixed

- A resource is no longer changed while something else reads its size through a key with a bracket in it, as in
  `aws_ebs_volume.data["a].b"].size`. Before, such a reader could be missed.
- The same goes for a reader that uses the longer name, as in `resource.aws_ebs_volume.data.size`.
- Invisible characters in a `for_each` key are written as `\u00ad` in addresses, as Terraform does.
- Two processes that start at the same moment on a new database no longer make one of them fail with `database is locked`.
- Hidden `.tf` files such as macOS's `._main.tf` are ignored, as Terraform does. They could make a whole module untraceable.
- `serve` keeps answering while it scans thousands of resources. Planning thousands of edits could block it for over a minute, and now
  takes seconds.
- When AWS limits the rate of requests, a scan slows down. Before, it reported some resources as `evaluation-failed`.
- A scan makes a sixth fewer AWS requests, and a change to many resources no longer reads all of their metrics at once.

## [0.1.0] - 2026-12-28

The first version.

### Added

- `terratrim scan`: checks a local directory once and prints the savings, the evidence and the diff.
- `terratrim explain`: says why one resource is or is not changed, with the evidence, where its size is set and what would help.
- `terratrim serve`: scans on a schedule, opens pull requests, watches what was deployed and opens a revert pull request when
  health degrades. It starts as a dry run. Resources that change together are each watched from the moment they are deployed.
- `terratrim demo`: plays the whole workflow on a simulated account.
- Rules for EC2 and RDS instance sizes, for newer EC2 generations, for moving gp2 volumes to gp3, and for lowering
  gp3 performance that is not used, root volumes included.
- A status page, a documented JSON API, a live event stream, Prometheus metrics and health checks.
- Optional notifications to a webhook, as signed JSON or for Slack, that survive a crash and are repeated until they are received.
- An optional API token, which also allows requesting a scan.
- A Docker image that runs as an ordinary user and keeps its database on a volume.
- A price catalogue built from the public AWS price lists, compared with the current prices every week.

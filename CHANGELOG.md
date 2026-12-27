# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

Nothing has been released yet. The first version will contain:

### Added

- `terratrim scan`: checks a local directory once and prints the savings, the evidence and the diff.
- `terratrim explain`: says why one resource is or is not changed, with the evidence, where its size is set and what would help.
- `terratrim serve`: scans on a schedule, opens pull requests, watches what was deployed and opens a revert pull request when
  health degrades. It starts as a dry run. Resources that change together are each watched from the moment they are deployed.
- `terratrim demo`: plays the whole workflow on a simulated account.
- Rules for EC2 and RDS instance sizes, for newer EC2 generations, and for moving gp2 volumes to gp3, root volumes included.
- A status page, a documented JSON API, a live event stream, Prometheus metrics and health checks.
- An optional API token, which also allows requesting a scan.
- A Docker image that runs as an ordinary user and keeps its database on a volume.
- A price catalogue built from the public AWS price lists, compared with the current prices every week.

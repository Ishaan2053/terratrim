# Security

## Reporting a vulnerability

Please do not open a public issue. On the repository's **Security** tab, choose **Report a vulnerability**. Say which
version or commit you used, what an attacker could do, and how to reproduce it. Leave out real credentials and state files.

Only the latest version gets fixes.

## What to know when running it

- **AWS access is read-only.** [docs/iam-policy.json](docs/iam-policy.json) lists every permission. Terratrim never runs
  `terraform apply`.
- **GitHub access can write.** It needs repository contents and pull requests, on the one repository it works on. Protect the
  base branch with required reviews, so that its token alone cannot change it.
- **Terraform state holds secrets**, such as database passwords. Terratrim reads all of the state but should never store, log
  or show secrets from it. If you find one in the database, the log, a pull request or a page, please report it.
- **There is no login unless you set `TERRATRIM_API_TOKEN`.** The status page and the API show resource names, sizes and costs.
  Terratrim listens on `127.0.0.1` unless you change `host`. In the Docker image it listens on every address of the container, so publish the port on `127.0.0.1`, as
  `compose.yaml` does, or set a token and add TLS in front.
- **A webhook sends data out.** If you set `TERRATRIM_WEBHOOK_URL`, that address receives the repository name, resource addresses,
  regions, sizes, savings, links to pull requests and the reason of each change, which can quote an error from AWS. The URL is a
  secret too: whoever knows a Slack webhook can post to it. Terratrim does not log it. Use `https`, because plain `http` is accepted.
- **Credentials come from the environment only,** and so does the webhook URL. A credential in `terratrim.json` or in
  `githubUrl` is rejected.

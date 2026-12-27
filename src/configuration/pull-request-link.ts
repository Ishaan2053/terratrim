import type { AppConfig } from './config.js';

export interface PullRequestLink {
  number: number;
  url: string;
}

/** Where people read a pull request. Null without one, or without a repository. */
export function pullRequestLink(
  number: number | null,
  { repo, githubUrl }: Pick<AppConfig, 'repo' | 'githubUrl'>,
): PullRequestLink | null {
  if (number === null || !repo) return null;
  // The API of GitHub Enterprise Server lives below the address people open in a browser.
  const site = (githubUrl ?? 'https://github.com').replace(/\/api\/v3\/?$/, '').replace(/\/+$/, '');
  return { number, url: `${site}/${repo.owner}/${repo.name}/pull/${number}` };
}

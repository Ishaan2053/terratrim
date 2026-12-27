import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';

export type GitHubCredentials =
  { token: string } | { appId: string | number; privateKey: string; installationId: string | number };

export interface OctokitOptions {
  /** GitHub Enterprise Server API root, e.g. `https://ghe.example.com/api/v3`. */
  baseUrl?: string;
  /** Limit for one HTTP request, including reading its body. */
  timeoutMs?: number;
}

export function createOctokit(credentials: GitHubCredentials, options: OctokitOptions = {}): Octokit {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const quiet = () => {};
  const common = {
    userAgent: 'terratrim',
    ...(options.baseUrl ? { baseUrl: options.baseUrl.replace(/\/+$/, '') } : {}),
    // Failures reach the caller as errors. Octokit would also print each one, including expected 404s.
    log: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    request: {
      fetch: (url: string, init: RequestInit) =>
        fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) }),
    },
  };

  if ('token' in credentials) {
    const token = credentials.token.trim();
    // fetch quotes an illegal header value in its error message, which would leak the token.
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('GitHub token is empty or contains invalid characters');
    return new Octokit({ ...common, auth: token });
  }

  const installationId = Number(credentials.installationId);
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new Error('GitHub App installationId must be a positive integer');
  }
  if (!String(credentials.appId).trim()) throw new Error('GitHub App appId is empty');
  if (!credentials.privateKey.trim()) throw new Error('GitHub App privateKey is empty');
  return new Octokit({
    ...common,
    authStrategy: createAppAuth,
    auth: { appId: credentials.appId, privateKey: credentials.privateKey, installationId },
  });
}

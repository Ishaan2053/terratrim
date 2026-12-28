export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The SDK waits forever by default, and one unanswered request would stop the whole workflow. `requestTimeout` alone only logs
 * a warning, and does not cover a body that stalls after the headers; `socketTimeout` does.
 */
export function clientOptions(region: string, timeoutMs = REQUEST_TIMEOUT_MS) {
  return {
    region,
    // Slows down when AWS limits the rate. Otherwise a scan of many resources loses those whose three attempts all fail.
    retryMode: 'adaptive',
    requestHandler: {
      connectionTimeout: Math.min(5_000, timeoutMs),
      requestTimeout: timeoutMs,
      throwOnRequestTimeout: true,
      socketTimeout: timeoutMs,
    },
  };
}

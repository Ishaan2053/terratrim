/** How many resources a scan looked at, or changes a tick, and how many of them failed. */
export interface RunSummary {
  checked: number;
  failed: number;
}

/** Usually a missing permission or an outage. One success is enough to rule those out. */
export function failedCompletely({ checked, failed }: RunSummary): boolean {
  return checked > 0 && failed === checked;
}

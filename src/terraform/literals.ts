export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const [x, y] = [toNumber(a), toNumber(b)];
  return x !== null && x === y;
}

/** Terraform converts between numbers and their decimal strings. Anything looser would hide drift. */
function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : null;
}

/** Keeps the author's choice between `3000` and `"3000"`. */
export function render(value: string | number, replacing: 'string' | 'number' | 'null'): string {
  if (replacing !== 'string' && typeof value === 'number') return String(value);
  if (replacing === 'number' && toNumber(value) !== null) return String(value);
  return JSON.stringify(String(value)).replace(/([$%])\{/g, '$1$1{');
}

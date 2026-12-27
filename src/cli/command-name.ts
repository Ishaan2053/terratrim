import { basename, relative } from 'node:path';

/** What to type to run this program again. A clone has no `terratrim` command unless someone links or installs it. */
export function commandName(script: string, cwd: string): string {
  if (basename(script) !== 'main.js' || /[\\/]node_modules[\\/]/.test(script)) return 'terratrim';
  // Every Windows shell takes forward slashes, and Git Bash takes nothing else.
  const path = relative(cwd, script).replaceAll('\\', '/');
  return `node ${path.includes(' ') ? `"${path}"` : path}`;
}

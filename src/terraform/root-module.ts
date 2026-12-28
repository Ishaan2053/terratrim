import { attempt, Refused } from '../core/refused.js';
import { ModuleReader } from './module-reader.js';
import { cleanDir } from './syntax.js';
import { type Source, varFilePaths } from './var-files.js';

/** The settings name a root module or var file that is not in the repository. No resource is to blame for that. */
export class RootModuleError extends Error {
  override readonly name = 'RootModuleError';
}

/**
 * Throws `RootModuleError` if nothing could be planned for `source` whatever the resources. `planEdits` does this
 * itself. Call it earlier to find out before reading any metrics.
 */
export function checkRootModule(source: Source): void {
  const modules = new ModuleReader(source.files);
  const root = cleanDir(source.rootDir);
  if (modules.moduleFiles(root).length === 0) {
    const link = modules.linkAbove(root);
    const problem = link
      ? `${link} is a symbolic link and is not followed`
      : `No Terraform files in the root module "${root}"`;
    throw new RootModuleError(`${problem}. Check --root / rootDir, and that this is your Terraform repository`);
  }
  const varFiles = attempt(() => varFilePaths(modules, source));
  if (varFiles instanceof Refused) throw new RootModuleError(`${varFiles.message}. Check --var-file / varFiles`);
}

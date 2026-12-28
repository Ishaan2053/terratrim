import { list } from './addresses.js';
import type { Configuration, Holder } from './configuration.js';
import { isWithin } from './files.js';
import { otherRootsWith } from './outside-callers.js';
import { unlistedVarFiles } from './var-files.js';

/** Hints in the repository that an edit reaches further than we can see. Too weak to refuse, too costly to keep quiet. */
export function caveatsFor(config: Configuration, holders: readonly Holder[]): string[] {
  const caveats: string[] = [];
  const others = unlistedEnvironments(config, holders);
  if (others.length > 0) {
    caveats.push(
      `Every environment deployed from this root module gets this edit. ${list(others)} also set its variables, but Terratrim was not told about them: check what they deploy.`,
    );
  }
  for (const holder of holders) {
    const { kind, file, name } = holder;
    // Terraform loads the others only in their own directory.
    if (kind !== 'tfvars' || /(^|\/)terraform\.tfvars$|\.auto\.tfvars$/.test(file)) continue;
    if (!isWithin(file, config.root.dir)) continue;
    const roots = otherRootsWith(config, holder).filter((dir) => isWithin(dir, config.root.dir));
    if (roots.length > 0) {
      caveats.push(
        `${list(roots)} also declares var.${name}. If it is deployed with ${file}, this edit reaches it too.`,
      );
    }
  }
  if (!config.source.files.repository) {
    const dirs = holders.filter(({ kind }) => kind !== 'tfvars').map(({ dir }) => dir);
    const reaching = new Set(dirs.flatMap((dir) => [...config.calls.reaching(dir)]));
    for (const { caller, dir, source } of config.calls.urlCallsTo(reaching)) {
      // No module can call itself, so this has to be another repository.
      if (config.calls.reaching(caller).has(dir)) continue;
      caveats.push(`${caller} uses ${source}. If that is this repository, this edit reaches it too.`);
    }
  }
  return caveats;
}

/** Var files of our root module that are not configured, and whose environments do not override every edit. */
function unlistedEnvironments(config: Configuration, holders: readonly Holder[]): string[] {
  const shared = holders.filter((holder) => holder.kind !== 'tfvars' || config.isShared(holder));
  if (shared.length === 0) return [];
  const { modules, root, source } = config;
  const { variables } = modules.dir(root.dir);
  return [...unlistedVarFiles(modules, source)]
    .filter(([, names]) => [...names].some((name) => variables.has(name)))
    .filter(([, names]) => shared.some((holder) => !(config.isShared(holder) && names.has(holder.name))))
    .map(([path]) => path);
}

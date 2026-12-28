import { attempt, Refused } from '../core/refused.js';
import type { Configuration, Holder } from './configuration.js';
import { isWithin } from './files.js';

/** Other root modules in the repository may use what we are about to edit, and we know nothing about their resources. */
export function rejectOutsideUse(config: Configuration, holder: Holder): void {
  if (config.modules.unread.has(holder.file)) {
    throw new Refused(
      'shared-source',
      `${holder.file} is a symbolic link, and an edit would reach whatever else uses it`,
    );
  }
  const read = config.fileReads.of(holder.file);
  if (read !== null) {
    throw new Refused('shared-source', `${read} may read ${holder.file} as a file, and would notice any edit`);
  }
  if (holder.kind === 'tfvars') {
    rejectLinks(config, holder.file, []);
    rejectOtherRoots(config, holder);
  } else {
    const reaching = config.calls.reaching(holder.dir);
    rejectLinks(config, holder.file, reaching);
    rejectOutsideCallers(config, holder.dir, reaching);
  }
}

function rejectOutsideCallers(config: Configuration, dir: string, reaching: ReadonlySet<string>): void {
  const outside = [...reaching].find((caller) => caller !== dir && !isOurs(config, caller));
  if (outside !== undefined) {
    throw new Refused('shared-source', `${dir} is also used by ${outside}, which is not tracked`);
  }
  // Without the repository's name this is only a possibility: see caveats.ts.
  const [byUrl] = config.source.files.repository ? config.calls.urlCallsTo(reaching) : [];
  if (byUrl) {
    throw new Refused('shared-source', `${dir} is also used by ${byUrl.caller} as ${byUrl.source}`);
  }
  const [unknown] = config.calls.unknown;
  if (unknown !== undefined && dir !== config.root.dir) {
    throw new Refused('shared-source', `${unknown}, so it may also use ${dir}`);
  }
}

/** A link gives the same files a second place, where another root may use them. */
function rejectLinks(config: Configuration, file: string, reaching: Iterable<string>): void {
  const used = [file, ...reaching];
  for (const [link, { target }] of config.modules.unread) {
    if (typeof target === 'string' && used.some((path) => isWithin(path, target))) {
      throw new Refused(
        'shared-source',
        `${file} is also used through the symbolic link ${link}, which is not tracked`,
      );
    }
  }
}

/**
 * A var file that lies outside our root is probably shared. The repository does not say with whom, so every directory
 * counts that could be a root and declares the variable. Modules never read var files, however they name their variables.
 */
function rejectOtherRoots(config: Configuration, holder: Holder): void {
  if (isWithin(holder.file, config.root.dir)) return;
  const [dir] = otherRootsWith(config, holder);
  if (dir !== undefined) {
    throw new Refused(
      'shared-source',
      `${holder.file} may also set var.${holder.name} of ${dir}, which is not tracked`,
    );
  }
}

/** Directories that could be another root and declare the variable that `holder` sets. */
export function otherRootsWith(config: Configuration, { name }: Holder): string[] {
  return [...config.modules.pathsByDir.keys()].filter(
    (dir) => !isOurs(config, dir) && !config.calls.isCalled(dir) && mayDeclare(config, dir, name),
  );
}

function mayDeclare({ modules }: Configuration, dir: string, variable: string): boolean {
  const module = attempt(() => modules.dir(dir));
  if (!(module instanceof Refused)) return module.variables.has(variable);
  const declaration = new RegExp(`\\bvariable\\s+"?${variable}\\b`);
  return modules.moduleFiles(dir).some((path) => {
    const text = modules.text(path);
    return text === null || (path.endsWith('.json') ? text.includes(`"${variable}"`) : declaration.test(text));
  });
}

function isOurs(config: Configuration, dir: string): boolean {
  return config.scopesOf(dir).length > 0 && !(attempt(() => config.modules.dir(dir)) instanceof Refused);
}

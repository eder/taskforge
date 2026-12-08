import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WorkspacePathOptions {
  allowRoot?: boolean;
  allowGitRead?: boolean;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

/** Resolve existing ancestors as well as the suffix of a file that does not exist yet. */
function resolvePhysicalPath(candidate: string): string {
  let ancestor = candidate;
  const suffix: string[] = [];
  for (;;) {
    try {
      // lstat sees dangling symlinks; realpath must reject those instead of treating
      // them as absent files and following them later during mkdir/writeFile.
      fs.lstatSync(ancestor);
      return path.resolve(fs.realpathSync(ancestor), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try {
        if (fs.lstatSync(ancestor).isSymbolicLink()) {
          throw new Error(`Cannot resolve dangling symlink: ${ancestor}`);
        }
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== 'ENOENT') throw linkError;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

/**
 * Validate lexical and physical workspace containment, including new files under
 * symlinked directories. This is a filesystem guard, not an OS-level sandbox.
 */
export function resolveSafeWorkspacePath(
  repoRoot: string,
  rawPath: string,
  options: WorkspacePathOptions = {},
): string {
  const root = path.resolve(repoRoot);
  const candidate = path.resolve(root, rawPath.trim() || '.');
  if (!isInside(root, candidate)) {
    throw new Error(`Path "${rawPath}" escapes the workspace boundary (${root}).`);
  }
  if (candidate === root && !options.allowRoot) {
    throw new Error('Path must point to a file or subdirectory inside the workspace.');
  }

  const checkGitMetadata = (relative: string): void => {
    if (
      !options.allowGitRead &&
      relative.split(path.sep).some((part) => part.toLowerCase() === '.git')
    ) {
      throw new Error(`Direct access to ".git" metadata is not permitted ("${rawPath}").`);
    }
  };
  checkGitMetadata(path.relative(root, candidate));

  const physicalRoot = resolvePhysicalPath(root);
  const physicalCandidate = resolvePhysicalPath(candidate);
  if (!isInside(physicalRoot, physicalCandidate)) {
    throw new Error(`Symlink "${rawPath}" escapes the workspace boundary.`);
  }
  checkGitMetadata(path.relative(physicalRoot, physicalCandidate));
  return candidate;
}

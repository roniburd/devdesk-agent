import { projectNames } from './web/projects';

/**
 * Where the Claude Board starts a session in a window with no folder open: Claude needs a folder to run in, not a
 * folder open in VS Code. The composer's Start in offers the folder picked last (Choose folder…) and the projects
 * other windows recorded lately (projects.json), and starts in the one chosen.
 */

/** A folder Start in offers, as named in the list (the folder's name, with its parent's when two share one). */
export interface StartFolder {
  name: string;
  dir: string;
}

/** The folders Start in offers: `picked` first when it is still there, then the `recent` project roots, once each. */
export function startFolders(picked: string | undefined, recent: readonly string[], exists: (dir: string) => boolean): StartFolder[] {
  const dirs = [...new Set([...(picked ? [picked] : []), ...recent])].filter((d) => d && exists(d));
  const names = projectNames(dirs);
  return dirs.map((dir) => ({ name: names.get(dir) ?? dir, dir }));
}

/** The folder a session starts in: the one picked when Start in offers it, else the first offered; none when there is none. */
export function startFolderOf(picked: string | undefined, folders: readonly StartFolder[]): string | undefined {
  return folders.find((f) => f.dir === picked)?.dir ?? folders[0]?.dir;
}

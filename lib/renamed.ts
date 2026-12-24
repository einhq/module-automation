/**
 * What a move changes in automations: the folders their nodes watch, which are text and so do not
 * follow a node as a link does. A home moves when its account or group gets a new name. What a shell
 * line or a script says is its owner's own text, and is found, not changed.
 */

import { ADMIN_ACCESS, type Command, followMoves, type PathMove } from '@ein/client';
import { groupHomePath, homePath } from '@ein/paths';
import type { AutomationsMoved, AutomationSpec, AutomationsRenamed } from './api.ts';
import { accounts, type AutomationFile, parseAutomationText, readAutomationFiles, readText, scriptNames, scriptsPath } from './automation-files.ts';
import { COMMON_KEYS, KINDS } from './automations/catalog.ts';
import { engineState } from './state.ts';

/** Where a path is now; the path itself when it did not move. */
type Follow = (path: string) => string;

/** The settings of a graph's nodes that are paths, each with its node. */
const pathsIn = (spec: AutomationSpec): { node: Record<string, unknown>; name: string; path: string }[] =>
  Object.values(spec.nodes ?? {}).flatMap((node) =>
    (KINDS[node?.type]?.settings ?? []).flatMap(({ name, type, path }) => {
      const value = node[name];
      return (type === 'folder' || path) && typeof value === 'string' ? [{ node, name, path: value }] : [];
    })
  );

/** A graph with each path its nodes are set to put where `follow` says it is. */
const moved = (spec: AutomationSpec, follow: Follow): AutomationSpec => {
  const copy = structuredClone(spec);
  for (const { node, name, path } of pathsIn(copy)) node[name] = follow(path);
  return copy;
};

/**
 * An automation's YAML with the paths its nodes are set to put where `follow` says they are, each by
 * writing `to` for `from`, and not a character else changed: of the places that say `from`, those
 * alone are written over that make the graph the moved one, so neither a shell line's nor a comment's is.
 */
const rewritePaths = (text: string, from: string, to: string, follow: Follow): string => {
  const { spec } = parseAutomationText(text);
  if (!spec) return text;
  const goal = JSON.stringify(moved(spec, follow));
  let now = text;
  let graph = JSON.stringify(spec);
  for (let at = now.indexOf(from); at !== -1 && graph !== goal; at = now.indexOf(from, at)) {
    const next = `${now.slice(0, at)}${to}${now.slice(at + from.length)}`;
    const read = parseAutomationText(next).spec;
    const changed = read && JSON.stringify(read) !== graph && JSON.stringify(moved(read, follow)) === goal;
    if (changed) {
      now = next;
      graph = JSON.stringify(read);
    }
    at += changed ? to.length : from.length;
  }
  return now;
};

/** `rewritePaths` for each path that is `from` or under it, put under `to`. */
export const movePaths = (text: string, from: string, to: string): string =>
  rewritePaths(text, from, to, (path) => path === from || path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path);

/** Whether `value`, or anything in it, is text that names the folder `home` or something under it. */
const names = (value: unknown, home: string): boolean => {
  if (typeof value === 'object' && value !== null) return Object.values(value).some((each) => names(each, home));
  if (typeof value !== 'string') return false;
  for (let at = value.indexOf(home); at !== -1; at = value.indexOf(home, at + 1)) {
    // Not the end of a longer path, nor the start of a longer name; a full stop may end a sentence.
    if (!/[\p{L}\p{N}._-]$/u.test(value.slice(0, at)) && !/^\.*[\p{L}\p{N}_-]/u.test(value.slice(at + home.length))) return true;
  }
  return false;
};

/** What in an automation, whose YAML is `text`, `isLeft` finds old paths in: its nodes, by their settings, and its scripts. */
const leftIn = async <T>(
  cmd: Command,
  file: AutomationFile,
  text: string,
  owner: string,
  isLeft: (value: unknown) => T | undefined | Promise<T | undefined>,
): Promise<(AutomationsRenamed['left'][number] & { found: T })[]> => {
  const { vfs } = cmd.sys;
  const left: (AutomationsRenamed['left'][number] & { found: T })[] = [];
  for (const [id, node] of Object.entries(parseAutomationText(text).spec?.nodes ?? {})) {
    const settings = Object.entries(node ?? {}).filter(([key]) => !(COMMON_KEYS as readonly string[]).includes(key));
    const found = await isLeft(settings.map(([, value]) => value));
    if (found) left.push({ automation: file.name, owner, node: id, found });
  }
  for (const script of await scriptNames(vfs, ADMIN_ACCESS, file.name)) {
    const found = await isLeft(await readText(vfs, ADMIN_ACCESS, `${scriptsPath(file.name)}/${script}`));
    if (found) left.push({ automation: file.name, owner, script, found });
  }
  return left;
};

/**
 * Do `change` for each of people's automations; a module's are its own files, and left alone. One that
 * fails stops none of the others: they are done, and then an error says which was not.
 */
const eachAutomation = async (cmd: Command, change: (file: AutomationFile, owner: string) => Promise<void>): Promise<void> => {
  const { vfs } = cmd.sys;
  const owners = accounts(vfs);
  const failed: string[] = [];
  for (const file of await readAutomationFiles(vfs, ADMIN_ACCESS)) {
    if (file.module) continue;
    try {
      await change(file, await owners.shownAs(file.owner));
    } catch (error) {
      failed.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed.length > 0) throw new Error(failed.join('; '));
};

/**
 * Have people's automations watch the home of an account or a group where it is, now that it is called
 * `to`, and say which nodes and scripts still name the old home.
 */
export const renameInAutomations = async (cmd: Command, kind: 'user' | 'group', from: string, to: string): Promise<AutomationsRenamed> => {
  const home = kind === 'user' ? homePath : groupHomePath;
  const old = home(from);
  const done: AutomationsRenamed = { automations: [], left: [] };
  const all = eachAutomation(cmd, async (file, owner) => {
    let text = file.text;
    if (await cmd.sys.vfs.rewrite(ADMIN_ACCESS, file.path, (before) => text = movePaths(before, old, home(to)))) done.automations.push(file.name);
    for (const { found: _, ...left } of await leftIn(cmd, file, text, owner, (value) => names(value, old) || undefined)) done.left.push(left);
  });
  // One that was held back while its folder was gone runs again.
  await all.finally(() => engineState()?.reload());
  return done;
};

/**
 * Have people's automations watch the folders they are set to where those are, now that `moves` were
 * made, and say which nodes and scripts still name a path that a move left empty. The engine reads
 * a file that is changed again by itself.
 */
export const moveInAutomations = async (cmd: Command, moves: PathMove[]): Promise<AutomationsMoved> => {
  const { vfs } = cmd.sys;
  const done: AutomationsMoved = { automations: [], left: [] };
  const goneFrom = async (value: unknown): Promise<string | undefined> => {
    for (const { from } of moves) if (names(value, from) && !(await vfs.exists(ADMIN_ACCESS, from))) return from;
  };
  await eachAutomation(cmd, async (file, owner) => {
    let text = file.text;
    const change = async (before: string): Promise<string> => {
      const { spec } = parseAutomationText(before);
      const followed = await followMoves(vfs, spec ? pathsIn(spec).map(({ path }) => path) : [], moves);
      text = before;
      for (const [from, to] of followed) text = rewritePaths(text, from, to, (path) => path === from ? to : path);
      return text;
    };
    if (await vfs.rewrite(ADMIN_ACCESS, file.path, change)) done.automations.push(file.name);
    for (const { found: path, ...left } of await leftIn(cmd, file, text, owner, goneFrom)) done.left.push({ ...left, path });
  });
  return done;
};

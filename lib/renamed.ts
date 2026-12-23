/**
 * What an account's or a group's new name changes in automations: the folders their nodes watch, for
 * its home is named after it. What a shell line or a script says is its owner's own text, and is
 * found, not changed.
 */

import { ADMIN_ACCESS, type Command } from '@ein/client';
import { groupHomePath, homePath } from '@ein/paths';
import type { AutomationSpec, AutomationsRenamed } from './api.ts';
import { accounts, parseAutomationText, readAutomationFiles, readText, scriptNames, scriptsPath } from './automation-files.ts';
import { COMMON_KEYS, KINDS } from './automations/catalog.ts';
import { engineState } from './state.ts';

/** A graph with each path its nodes are set to, `from` or under it, put under `to`. */
const moved = (spec: AutomationSpec, from: string, to: string): AutomationSpec => {
  const copy = structuredClone(spec);
  for (const node of Object.values(copy.nodes ?? {})) {
    for (const { name, type, path } of KINDS[node?.type]?.settings ?? []) {
      const value = node[name];
      if ((type === 'folder' || path) && typeof value === 'string' && (value === from || value.startsWith(`${from}/`))) node[name] = `${to}${value.slice(from.length)}`;
    }
  }
  return copy;
};

/**
 * An automation's YAML with the paths its nodes are set to moved from under `from` to under `to`, and
 * not a character else changed: of the places that say `from`, those alone are written over that make
 * the graph the moved one, so neither a shell line's nor a comment's is.
 */
export const movePaths = (text: string, from: string, to: string): string => {
  const { spec } = parseAutomationText(text);
  if (!spec) return text;
  const goal = JSON.stringify(moved(spec, from, to));
  let now = text;
  let graph = JSON.stringify(spec);
  for (let at = now.indexOf(from); at !== -1 && graph !== goal; at = now.indexOf(from, at)) {
    const next = `${now.slice(0, at)}${to}${now.slice(at + from.length)}`;
    const read = parseAutomationText(next).spec;
    const changed = read && JSON.stringify(read) !== graph && JSON.stringify(moved(read, from, to)) === goal;
    if (changed) {
      now = next;
      graph = JSON.stringify(read);
    }
    at += changed ? to.length : from.length;
  }
  return now;
};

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

/**
 * Have people's automations watch the home of an account or a group where it is, now that it is called
 * `to`, and say which nodes and scripts still name the old home. A module's automations are its own
 * files, and left alone. An automation that cannot be written stops none of the others: they are done,
 * and then an error says which was not.
 */
export const renameInAutomations = async (cmd: Command, kind: 'user' | 'group', from: string, to: string): Promise<AutomationsRenamed> => {
  const { vfs } = cmd.sys;
  const home = kind === 'user' ? homePath : groupHomePath;
  const old = home(from);
  const owners = accounts(vfs);
  const done: AutomationsRenamed = { automations: [], left: [] };
  const failed: string[] = [];
  for (const file of await readAutomationFiles(vfs, ADMIN_ACCESS)) {
    if (file.module) continue;
    try {
      let text = file.text;
      if (await vfs.rewrite(ADMIN_ACCESS, file.path, (before) => text = movePaths(before, old, home(to)))) done.automations.push(file.name);
      const left = { automation: file.name, owner: await owners.shownAs(file.owner) };
      for (const [id, node] of Object.entries(parseAutomationText(text).spec?.nodes ?? {})) {
        const settings = Object.entries(node ?? {}).filter(([key]) => !(COMMON_KEYS as readonly string[]).includes(key));
        if (names(settings.map(([, value]) => value), old)) done.left.push({ ...left, node: id });
      }
      for (const script of await scriptNames(vfs, ADMIN_ACCESS, file.name)) {
        if (names(await readText(vfs, ADMIN_ACCESS, `${scriptsPath(file.name)}/${script}`), old)) done.left.push({ ...left, script });
      }
    } catch (error) {
      failed.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // One that was held back while its folder was gone runs again.
  await engineState()?.reload();
  if (failed.length > 0) throw new Error(failed.join('; '));
  return done;
};

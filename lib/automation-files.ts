/**
 * The automations' files: people's under `/etc/automations/<name>.yaml`, each run as its file's
 * owner, and modules' under `/etc/automations.d/<module>/<name>.yaml`, run as the administrator.
 *
 * A person's file anyone but its owner may write, by its mode or its access list, is not run:
 * whoever could change it would act as the owner. That is the rule sshd keeps for a key file, and
 * `chmod 755` is the way out.
 *
 * A person's automation keeps its own scripts as children of its file, `<name>.yaml/scripts/<script>`,
 * under the same rule: run as the owner, and only while no one else may change them.
 *
 * Whether one is on: a person's file's `enabled` attr, else its YAML's `enabled`. A module's file is
 * the module's and is replaced with it, so the administrator's choice for it is kept in the
 * `enabled` attr of `/etc/automations.d`, by name.
 */

import type { DeviceAttrs, EndpointAttrs, FormerUser } from '@ein/api';
import { type Access, ADMIN_ACCESS, NodeError, type NodeProps, type NodeVFS, readFormerUsers, readRange, SYSTEM_TIME_ZONE, type UserAttrs, verifyAccess } from '@ein/client';
import { devicePath, USERS_PATH } from '@ein/paths';
import { parse } from '@std/yaml';
import type { AutomationProblem, AutomationSpec, AutomationValue } from './api.ts';
import type { LocalTime } from './automations/engine.ts';
import { type Automation, readAutomation } from './automations/graph.ts';
import { AUTOMATIONS_DIR, MODULE_AUTOMATIONS_DIR, MODULE_RUN_LOGS_DIR, MODULE_STATE_DIR, RUN_LOGS_DIR, SCRIPTS_FOLDER, STATE_DIR } from './paths.ts';
import { localTimeIn } from './time.ts';

export type AutomationFile = {
  /** `<name>`, or `<module>/<name>`. */
  name: string;
  path: string;
  module?: string;
  /** Whose rights it runs with: its owner's, the administrator's for a module's. */
  owner: number;
  text: string;
  /** The YAML parsed, when it is YAML. */
  spec?: AutomationSpec;
  automation?: Automation;
  enabled: boolean;
  /** Why it is not run. */
  problems: AutomationProblem[];
};

/** The errors that say there is no such node, or none for whoever reads. */
const NONE_CODES = ['NODE_NOT_FOUND', 'NODE_ACCESS_DENIED', 'NODE_SOFTLINK_LOOP'];

/** Whether `error` says there is no such node, or none for whoever reads. */
export const isNone = (error: unknown): boolean => error instanceof NodeError && NONE_CODES.includes(error.code);

/**
 * What `read` finds, undefined when there is no such node or none for whoever reads. Any other error
 * is let through: it says nothing of the node, which may be read the next time.
 */
export const orNone = async <T>(read: Promise<T>): Promise<T | undefined> => {
  try {
    return await read;
  } catch (error) {
    if (isNone(error)) return undefined;
    throw error;
  }
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** Whether `name` names an automation: `<name>` or `<module>/<name>`. */
export const isAutomationName = (name: string): boolean => {
  const parts = name.split('/');
  return parts.length <= 2 && parts.every((part) => NAME.test(part));
};

/** An automation's file: a name with a module in it is the module's. */
export const automationPath = (name: string): string => name.includes('/') ? `${MODULE_AUTOMATIONS_DIR}/${name}.yaml` : `${AUTOMATIONS_DIR}/${name}.yaml`;

/** An automation's name from its file's path, undefined for a path that holds no automation. */
export const automationName = (path: string): string | undefined => {
  for (const dir of [AUTOMATIONS_DIR, MODULE_AUTOMATIONS_DIR]) {
    if (!path.startsWith(`${dir}/`) || !path.endsWith('.yaml')) continue;
    const name = path.slice(dir.length + 1, -'.yaml'.length);
    if (isAutomationName(name) && (dir === MODULE_AUTOMATIONS_DIR) === name.includes('/')) return name;
  }
  return undefined;
};

/** The folder of an automation's own scripts, a child of its file. */
export const scriptsPath = (name: string): string => `${automationPath(name)}/${SCRIPTS_FOLDER}`;

/** An automation's run log, and where what it keeps over a restart is. */
export const runLogPath = (name: string): string => name.includes('/') ? `${MODULE_RUN_LOGS_DIR}/${name}` : `${RUN_LOGS_DIR}/${name}`;
export const statePath = (name: string): string => name.includes('/') ? `${MODULE_STATE_DIR}/${name}.json` : `${STATE_DIR}/${name}.json`;

/** The names of the automations that have a state file, whether there still is such an automation or not. */
export const stateNames = async (vfs: NodeVFS): Promise<string[]> => {
  const under = async (dir: string, prefix = '') =>
    (await vfs.children(ADMIN_ACCESS, dir).catch(() => []))
      .filter((child) => child.node.type === 'file' && child.name.endsWith('.json'))
      .map((child) => `${prefix}${child.name.slice(0, -'.json'.length)}`);
  const modules = await vfs.children(ADMIN_ACCESS, MODULE_STATE_DIR).catch(() => []);
  const names = [...await under(STATE_DIR), ...(await Promise.all(modules.map(({ name }) => under(`${MODULE_STATE_DIR}/${name}`, `${name}/`)))).flat()];
  return names.filter(isAutomationName);
};

/** Whether anyone but its owner may write a node: by its group or other bits, or an access list entry. */
const othersMayWrite = (props: NodeProps): boolean => {
  if ((props.mode & 0o022) !== 0) return true;
  return (props.acl ?? []).some((entry) => {
    if (entry.uid === props.uid) return false;
    const access: Access = { uid: entry.uid ?? -1, gid: entry.gid ?? -1, gids: entry.gid !== undefined ? [entry.gid] : [] };
    return verifyAccess(access, { uid: props.uid, gid: props.gid, mode: 0, acl: [entry] }, 'w');
  });
};

/** Whether anyone but `owner` may change a node: its owner being another, or its mode or access list. */
const othersMayChange = (props: NodeProps, owner: number): boolean => (props.uid !== owner && props.uid !== ADMIN_ACCESS.uid) || othersMayWrite(props);

/**
 * Why the automation `name` may not run its script `script` as its owner, `access`: there is none, the
 * owner may not reach, read and run it, or anyone else may change it or its folder. Throws when that
 * could not be read.
 */
export const scriptProblem = async (vfs: NodeVFS, access: Access, name: string, script: string): Promise<string | undefined> => {
  const folder = scriptsPath(name);
  const [dir, node] = await Promise.all([
    orNone(vfs.get(ADMIN_ACCESS, folder)),
    orNone(vfs.get(ADMIN_ACCESS, `${folder}/${script}`)),
  ]);
  if (!dir || !node || node.type !== 'file') return `it has no script ${script}`;
  const reached = await orNone(vfs.get(access, `${folder}/${script}`));
  if (!reached || !verifyAccess(access, node.props, 'r') || !verifyAccess(access, node.props, 'x')) {
    return `its owner may not run the script ${script}: chmod 755 it, its folder and the automation's file`;
  }
  if (othersMayChange(dir.props, access.uid) || othersMayChange(node.props, access.uid)) {
    return `others than its owner may change the script ${script}, so it is not run (chmod 755 it and its folder, both the owner's, and no one else on their access lists may write)`;
  }
  return undefined;
};

/** The names of an automation's own scripts, read as `access`. */
export const scriptNames = async (vfs: NodeVFS, access: Access, name: string): Promise<string[]> =>
  (await vfs.children(access, scriptsPath(name)).catch(() => [])).filter((child) => child.node.type === 'file').map((child) => child.name).sort();

export const readText = async (vfs: NodeVFS, access: Access, path: string): Promise<string> => {
  const handle = await vfs.open(access, path, { mode: 'r' });
  try {
    return await new Response(handle.readable).text();
  } finally {
    await handle.close();
  }
};

/**
 * Write `text` at `path`: a new file on the db tier, its owner's alone to change and open to pass
 * through, so its scripts can be children of it; an old one's text replaced in one step, its children kept.
 */
export const writeText = async (vfs: NodeVFS, access: Access, path: string, text: string, mode = 0o755): Promise<boolean> => {
  const created = !(await vfs.exists(access, path));
  if (created) {
    const at = path.lastIndexOf('/');
    await vfs.create(access, 'file', path.slice(0, at) || '/', path.slice(at + 1), {
      props: { uid: access.uid, mode, tier: 'db' },
      attrs: { name: path.slice(at + 1), mimetype: path.endsWith('.json') ? 'application/json' : 'application/yaml', size: 0 },
    });
  }
  await vfs.rewrite(access, path, () => text);
  return created;
};

/** The administrator's choices for modules' automations, by name: on or off, whatever the YAML says. Throws when they could not be read. */
export const moduleSwitches = async (vfs: NodeVFS): Promise<Record<string, boolean>> => {
  const node = await orNone(vfs.get<{ enabled?: Record<string, boolean> }>(ADMIN_ACCESS, MODULE_AUTOMATIONS_DIR));
  return node?.attrs.enabled ?? {};
};

/** An automation's text read as YAML and checked, with what is wrong with it. */
export const parseAutomationText = (text: string): { spec?: AutomationSpec; automation?: Automation; problems: AutomationProblem[] } => {
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (error) {
    return { problems: [{ message: `it is not YAML: ${error instanceof Error ? error.message.split('\n')[0] : error}` }] };
  }
  const { automation, problems } = readAutomation(raw);
  return { spec: raw as AutomationSpec, automation, problems };
};

/** One automation's file, read as `access`. */
export const readAutomationFile = async (vfs: NodeVFS, access: Access, path: string, switches: Record<string, boolean> = {}): Promise<AutomationFile> => {
  const name = automationName(path);
  if (!name) throw new Error(`${path} is no automation's file: they are ${AUTOMATIONS_DIR}/<name>.yaml and ${MODULE_AUTOMATIONS_DIR}/<module>/<name>.yaml`);
  const module = name.includes('/') ? name.split('/')[0] : undefined;
  const node = await vfs.get<{ enabled?: boolean }>(access, path);
  const text = await readText(vfs, access, path);
  const { spec, automation, problems } = parseAutomationText(text);
  if (!module && othersMayWrite(node.props)) {
    problems.unshift({ message: 'others than its owner may change it, so it is not run (chmod 755, and no one else on its access list may write)' });
  }
  const own = module ? switches[name] : node.attrs.enabled;
  return {
    name,
    path,
    ...(module ? { module } : {}),
    owner: module ? ADMIN_ACCESS.uid : node.props.uid,
    text,
    ...(spec ? { spec } : {}),
    ...(automation ? { automation } : {}),
    enabled: typeof own === 'boolean' ? own : automation?.enabled ?? (spec as { enabled?: unknown } | undefined)?.enabled !== false,
    problems,
  };
};

const yamlChildren = async (vfs: NodeVFS, access: Access, dir: string): Promise<string[]> =>
  (await vfs.children(access, dir).catch(() => [])).filter((child) => child.name.endsWith('.yaml') && child.node.type === 'file').map((child) => `${dir}/${child.name}`);

/** Every automation's file `access` may read: people's, then modules', by name. */
const automationPaths = async (vfs: NodeVFS, access: Access): Promise<string[]> => {
  const own = await yamlChildren(vfs, access, AUTOMATIONS_DIR);
  const modules = await vfs.children(access, MODULE_AUTOMATIONS_DIR).catch(() => []);
  const theirs = (await Promise.all(modules.map((child) => yamlChildren(vfs, access, `${MODULE_AUTOMATIONS_DIR}/${child.name}`)))).flat();
  return [...own.sort(), ...theirs.sort()].filter((path) => automationName(path) !== undefined);
};

/** Every automation `access` may read; one that could not be read is left out, as a module's is when whether it is on could not. */
export const readAutomationFiles = async (vfs: NodeVFS, access: Access): Promise<AutomationFile[]> => {
  const switches = await moduleSwitches(vfs).catch(() => undefined);
  const files: AutomationFile[] = [];
  for (const path of await automationPaths(vfs, access)) {
    try {
      if (switches || !automationName(path)?.includes('/')) files.push(await readAutomationFile(vfs, access, path, switches));
    } catch {
      // gone, or not readable, since it was listed
    }
  }
  return files;
};

/**
 * Whether an automation `readAutomationFiles` did not find is gone. A module's is not while its link
 * in `/etc/automations.d` is there and leads nowhere: `mod install` renames the module's old folder
 * away before the new one takes its place. Nor is one it cannot be told of.
 */
export const automationGone = async (vfs: NodeVFS, name: string): Promise<boolean> => {
  const path = automationPath(name);
  const folder = path.slice(0, path.lastIndexOf('/'));
  try {
    // The folder before the file: one that is back since the automations were read has its files again.
    if (!(await vfs.exists(ADMIN_ACCESS, folder))) return !(await vfs.exists(ADMIN_ACCESS, folder, { follow: false }));
    return !(await vfs.exists(ADMIN_ACCESS, path)) || (await vfs.get(ADMIN_ACCESS, path)).type !== 'file';
  } catch {
    return false;
  }
};

/** Accounts' names by their uids. */
export const accounts = (vfs: NodeVFS) => {
  const names = new Map<number, string>();
  let former: Promise<Map<number, FormerUser>> | undefined;
  const accountOf = async (uid: number): Promise<string | undefined> => {
    if (!names.has(uid)) {
      for (const entry of await vfs.children<UserAttrs>(ADMIN_ACCESS, USERS_PATH)) {
        if (entry.node.type === 'user' && typeof entry.node.attrs.uid === 'number') names.set(entry.node.attrs.uid, entry.name);
      }
    }
    return names.get(uid);
  };
  return {
    /** The account of `uid`, by the name an access is looked up with; undefined when there is none. Throws when the accounts could not be read. */
    nameOf: accountOf,
    /** What `uid` is shown as: its account's name, a deleted one's too. */
    async shownAs(uid: number): Promise<string> {
      return await accountOf(uid).catch(() => undefined) ?? (await (former ??= readFormerUsers(vfs))).get(uid)?.username ?? String(uid);
    },
    forget(): void {
      names.clear();
      former = undefined;
    },
  };
};

/** What an account finds at an endpoint: whether it may read and write it, whether it holds presses, and its latest reading. */
type EndpointState = { readable: boolean; writable: boolean; events: boolean; value?: AutomationValue; at?: number };

/** An endpoint as `access` finds it; throws when that could not be read. */
export const endpointState = async (vfs: NodeVFS, access: Access, endpoint: string): Promise<EndpointState> => {
  const [device, name] = endpoint.split('/');
  const path = `${devicePath(device)}/${name}`;
  const node = await orNone(vfs.get<EndpointAttrs>(access, path));
  if (!node || !verifyAccess(access, node.props, 'r')) {
    return { readable: false, writable: node ? verifyAccess(access, node.props, 'w') : false, events: false };
  }
  const state: EndpointState = { readable: true, writable: verifyAccess(access, node.props, 'w'), events: node.attrs.events === true };
  if (state.events) return state;
  const [last] = await readRange<{ value?: AutomationValue }>(vfs, access, path, { limit: 1 });
  const value = last?.value && typeof last.value === 'object' && 'value' in last.value ? last.value.value : undefined;
  return value === undefined ? state : { ...state, value, at: last.at };
};

/** Whether `access` may read the folder at `path` and pass through it, as a file node watching it needs. Throws when that could not be read. */
export const folderReadable = async (vfs: NodeVFS, access: Access, path: string): Promise<boolean> => {
  const node = await orNone(vfs.get(access, path));
  return node !== undefined && verifyAccess(access, node.props, 'r') && verifyAccess(access, node.props, 'x');
};

/** Whether each device is online, as far as its driver said, read as `access`. Throws when that could not be read. */
export const onlineOf = async (vfs: NodeVFS, access: Access, devices: string[]): Promise<Map<string, boolean>> => {
  const online = new Map<string, boolean>();
  for (const device of devices) {
    const node = await orNone(vfs.get<DeviceAttrs>(access, devicePath(device)));
    if (node && typeof node.attrs.online === 'boolean') online.set(device, node.attrs.online);
  }
  return online;
};

/** The day, the minute of the day and the weekday at `ms`, in the system's time zone. */
export const localTime = (ms: number): LocalTime => localTimeIn(ms, SYSTEM_TIME_ZONE);

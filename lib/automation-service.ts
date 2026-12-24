/**
 * The automation engine service: every automation that is on and has nothing wrong with it, each
 * fed from a durable queue bound to every device's readings, presses and coming and going (`dev.#`),
 * from a second one bound to EiN's events while an automation listens for them, and by a clock, and
 * read again when its file changes.
 *
 * Each runs with its owner's rights: it hears only the endpoints its owner may read and the events
 * about nodes its owner may read, is primed with the latest readings as its owner reads them,
 * writes controls and raises events through the VFS as its owner, and runs shell lines and its own
 * scripts (children of its file) through `runas` as its owner, in text mode. Its file nodes watch
 * their folders through a VFS subscription as its owner, which passes on only the files the owner
 * may read. Those rights are checked when it is read, every minute after, and when anything under
 * its file changes; one that lost them is held back, saying why. A script is checked once more
 * just before it runs: held back as well while anyone but the owner may change it. An event an automation raised
 * reaches pipelines, not automations, so two cannot set each other off for ever.
 *
 * A file whose change does not change how it runs (a node moved, a label) keeps its engine and
 * timers. A changed one starts afresh, primed, and takes over the deadlines its nodes waited for, what
 * they last sent and when a throttle did, those the change tells something else aside; so does every one when the
 * service starts, from its state file, whether it was changed meanwhile or not: what came while the
 * service was down is a change from that. What one kept is forgotten when it is turned off, removed or
 * made invalid, while the service is stopped too; one held back for its owner's rights as the service
 * starts keeps it until it may run.
 *
 * It also runs the `virtual` driver (`virtual.ts`), whose devices' readings it works out from the
 * same messages.
 *
 * A message said more than a minute before the service started (it waited in the queue while the
 * service was down) or replayed by a driver, as an MQTT broker's retained one is, moves state but
 * acts on nothing: a press from an hour ago does not switch a lamp now. A reading's own time is not judged otherwise: a throttled
 * one is published with the time it came, which may be minutes before.
 */

import type { DeviceMessage } from '@ein/api';
import {
  type Access,
  accessOfUser,
  ADMIN_ACCESS,
  type Command,
  type DomainEvent,
  EVENTS_NODE_PATH,
  EVENTS_ROUTING_KEY,
  type NodeEvent,
  PIPELINE_EVENTS_ROUTING_KEY,
  type ResourceHandleIf,
  shq,
  verifyAccess,
} from '@ein/client';
import type { AutomationProblem, AutomationSpec, AutomationValue } from './api.ts';
import {
  accounts,
  type AutomationFile,
  automationPath,
  endpointState,
  folderReadable,
  localTime,
  onlineOf,
  readAutomationFiles,
  readText,
  runLogPath,
  scriptProblem,
  scriptsPath,
  stateNames,
  statePath,
  writeText,
} from './automation-files.ts';
import {
  type Action,
  AutomationEngine,
  type DeviceEvent,
  eventMatches,
  type FactEvent,
  type FileEvent,
  type HandedOver,
  handedOver,
  type Kept,
  type LogEntry,
  type Message,
  readsOf,
} from './automations/engine.ts';
import { type Automation, fingerprint, readAutomation } from './automations/graph.ts';
import {
  AUTOMATION_EVENTS_QUEUE,
  AUTOMATIONS_DIR,
  AUTOMATIONS_KEYS,
  AUTOMATIONS_QUEUE,
  MODULE_AUTOMATIONS_DIR,
  MODULE_RUN_LOGS_DIR,
  MODULE_STATE_DIR,
  RUN_LOGS_DIR,
  STATE_DIR,
} from './paths.ts';
import { setEngineState } from './state.ts';
import { startVirtualDevices } from './virtual.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const TICK_MS = 10_000;
const RELOAD_DELAY_MS = 1000;
/** How often the owners' rights are checked again. */
const RECHECK_MS = 60_000;
/** How often what the automations keep over a restart is written to their state files, when it changed. */
const SAVE_MS = 5000;
/** A message said this long before the service started moves state but acts on nothing; a deadline this late is dropped. */
const STALE_MS = 60_000;
/** The most of what a shell line or script prints that is read for what it sends on. */
const OUTPUT_MAX = 4096;

type ServiceOptions = {
  cmd: Command;
  stopped: Promise<void>;
  /** The group whose members write automations, which owns their folder. */
  automationGid?: number;
};

/** An automation's state file: what its engine kept, and the graph it ran then. */
type StateFile = Kept & { spec: AutomationSpec };

type Run = {
  file: AutomationFile;
  engine: AutomationEngine;
  owner: string;
  access: Access;
  /** What decides how it runs: its graph without positions, its owner, its rights. */
  key: string;
  /** The endpoints and devices whose messages it is given. */
  hears: Set<string>;
  /** The events it listens for, as patterns. */
  events: string[];
  /** What was last written to its state file. */
  saved: string;
  /** Its file nodes' folders, watched as its owner. */
  watches: { unsubscribe(): Promise<void> }[];
};

const parent = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** A device's message as an automation hears it, with when it was said, in ms. A track's fix is none of an automation's. */
const eventOf = (data: unknown): (DeviceEvent & { retained?: boolean }) | undefined => {
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Partial<DeviceMessage>;
  if (typeof record.device !== 'string') return undefined;
  const at = Date.parse(record.at ?? '') || Date.now();
  const retained = record.retained ? { retained: true } : {};
  if (record.endpoint === undefined) return typeof record.online === 'boolean' ? { device: record.device, online: record.online, at, ...retained } : undefined;
  if (typeof record.endpoint !== 'string' || record.value === undefined) return undefined;
  return { device: record.device, endpoint: record.endpoint, value: record.value, ...(record.event ? { event: true } : {}), at, ...retained };
};

/** What a file node makes of a change under its folder: a file made or moved there, written, gone. */
const fileEventsOf = (folder: string, event: NodeEvent): FileEvent[] => {
  const at = event.timestamp;
  switch (event.type) {
    case 'created':
      return [{ folder, path: event.path, change: 'came', ...(Number(event.node.attrs.size) > 0 ? {} : { empty: true }), at }];
    case 'moved': {
      // Renamed within the folder, as a scanner does with the file it wrote under a name of its own.
      const from: FileEvent[] = event.fromPath && parent(event.fromPath) === folder ? [{ folder, path: event.fromPath, change: 'gone', at }] : [];
      return [...from, { folder, path: event.path, change: 'came', at }];
    }
    case 'updated':
      return event.node.attrs.writtenAt !== event.previousNode?.attrs.writtenAt ? [{ folder, path: event.path, change: 'written', at }] : [];
    case 'deleted':
      return [{ folder, path: event.path, change: 'gone', at }];
    default:
      return [];
  }
};

/** Who raises the events an automation raises: those reach pipelines, never an automation. */
const RAISED_BY = 'automation';

/** One of EiN's events as an automation hears it, with when it was said, in ms. */
const factOf = (data: unknown): (FactEvent & { source?: string }) | undefined => {
  if (!data || typeof data !== 'object') return undefined;
  const event = data as Partial<DomainEvent>;
  if (typeof event.type !== 'string' || typeof event.subject !== 'string') return undefined;
  return {
    type: event.type,
    subject: event.subject,
    ...(event.data && typeof event.data === 'object' ? { data: event.data } : {}),
    at: typeof event.time === 'number' ? event.time : Date.now(),
    ...(typeof event.source === 'string' ? { source: event.source } : {}),
  };
};

/**
 * The routing keys the events `patterns` name come on: a pipeline's run starting and ending
 * (`pipeline.…`) on the pipeline engine's own, every other on `/dev/events`'.
 */
const eventKeys = (patterns: string[]): string[] => {
  const keys = new Set<string>();
  for (const pattern of patterns) {
    const first = pattern.split('.')[0];
    if (first === 'pipeline' || first === '*' || first === '#') keys.add(PIPELINE_EVENTS_ROUTING_KEY);
    if (first !== 'pipeline') keys.add(EVENTS_ROUTING_KEY);
  }
  return [...keys].sort();
};

export const runAutomationService = async ({ cmd, stopped, automationGid }: ServiceOptions): Promise<void> => {
  const { vfs } = cmd.sys;
  const log = (line: string) => cmd.writeLn(`automation-engine: ${line}`).catch(() => {});
  const group = automationGid === undefined ? {} : { gid: automationGid };
  let stopping = false;
  stopped.then(() => stopping = true);

  await vfs.ensure(cmd.access, 'directory', parent(AUTOMATIONS_DIR), leaf(AUTOMATIONS_DIR), { props: { mode: 0o770, ...group } });
  await vfs.ensure(cmd.access, 'directory', parent(MODULE_AUTOMATIONS_DIR), leaf(MODULE_AUTOMATIONS_DIR), { props: { mode: 0o755 } });
  for (const dir of [RUN_LOGS_DIR, MODULE_RUN_LOGS_DIR]) await vfs.ensure(cmd.access, 'directory', parent(dir), leaf(dir), { props: { mode: 0o755 } });
  for (const dir of [STATE_DIR, MODULE_STATE_DIR]) await vfs.ensure(cmd.access, 'directory', parent(dir), leaf(dir), { props: { mode: 0o700 } });
  await vfs.ensure(cmd.access, 'queue', parent(AUTOMATIONS_QUEUE), leaf(AUTOMATIONS_QUEUE), { attrs: { routingKeys: AUTOMATIONS_KEYS } });
  await vfs.update(cmd.access, AUTOMATIONS_QUEUE, { attrs: { routingKeys: AUTOMATIONS_KEYS } });
  await vfs.ensure(cmd.access, 'queue', parent(AUTOMATION_EVENTS_QUEUE), leaf(AUTOMATION_EVENTS_QUEUE), { attrs: { routingKeys: [] } });

  const virtual = cmd.sys.devices ? await startVirtualDevices(cmd, log) : undefined;
  const users = accounts(vfs);
  const runs = new Map<string, Run>();
  /** The automations whose state file no run has: what they kept when the service, or their run, last stopped. */
  const unclaimed = new Set(await stateNames(vfs));
  /** Whether what waited in the devices' queue when the service started has been handed on. */
  let caughtUp = false;
  /** Every automation read, with why it does not run. */
  let known = new Map<string, AutomationProblem[]>();
  const state = {
    actions: 0,
    known: () => new Map([...known].map(([name, problems]) => [name, { running: runs.has(name), problems }])),
    status: (name: string) => runs.get(name)?.engine.status(),
    press: (name: string, node: string) => {
      const run = runs.get(name);
      if (!run) throw new Error(`${name} is not running`);
      run.engine.press(node);
    },
    reload: () => load(true),
  };

  /** Append to an automation's run log, its owner's alone to read. */
  const runLog = async (run: Run, entry: LogEntry) => {
    const path = runLogPath(run.file.name);
    try {
      if (!(await vfs.exists(ADMIN_ACCESS, path))) {
        if (run.file.module) await vfs.ensure(ADMIN_ACCESS, 'directory', MODULE_RUN_LOGS_DIR, run.file.module, { props: { mode: 0o755 } });
        await vfs.ensure(ADMIN_ACCESS, 'log', parent(path), leaf(path), { props: { uid: run.file.owner, mode: 0o600 }, attrs: { retention: '30 day' } });
      }
      const handle = await vfs.open(ADMIN_ACCESS, path, { mode: 'a' });
      try {
        await handle.write(encoder.encode(JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n'));
      } finally {
        await handle.close();
      }
    } catch (error) {
      await log(`${run.file.name}: its run log: ${error}`);
    }
  };

  /** Write a line to a node as the run's owner. */
  const writeAs = async (run: Run, path: string, line: string) => {
    const handle = await vfs.open(run.access, path, { mode: 'w' });
    try {
      await handle.write(encoder.encode(`${line}\n`));
    } finally {
      await handle.close();
    }
  };

  const act = async (run: Run, action: Action) => {
    state.actions++;
    if (action.kind === 'control') return await writeAs(run, `/dev/${action.endpoint}`, action.value);
    if (action.kind === 'event') {
      const event: DomainEvent = { id: crypto.randomUUID(), type: action.type, subject: action.subject, time: Date.now(), source: RAISED_BY, data: action.data };
      return await writeAs(run, EVENTS_NODE_PATH, JSON.stringify(event));
    }
    const what = action.kind === 'script' ? `scripts/${action.script}` : action.line;
    if (action.kind === 'script') {
      // Again at the moment it runs: whoever could change it between two checks would run as the owner.
      const problem = await scriptProblem(vfs, run.access, run.file.name, action.script);
      if (problem) throw new Error(problem);
    }
    const exports = Object.entries(action.env).map(([name, value]) => `${name}=${shq(value)}`).join(' ');
    // As in a terminal, whatever shell the service was started from: commands print text, not JSON.
    const command = `unset JSON_OUTPUT; export ${exports}; ${action.kind === 'script' ? shq(`${scriptsPath(run.file.name)}/${action.script}`) : action.line}`;
    const result = await cmd.execute(`runas ${run.file.owner} ${shq(command)}`, { timeoutMs: action.timeoutMs });
    if (result.timedOut) throw new Error(`${what}: still running after ${action.timeoutMs / 1000} s, so stopped`);
    if (result.code !== 0) throw new Error(`${what} failed (${result.code})${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 300)}` : ''}`);
    return result.stdout.slice(0, OUTPUT_MAX);
  };

  /** The run's rights over what it reads and writes, or why it may not run. */
  const rights = async (file: AutomationFile, access: Access): Promise<AutomationProblem[]> => {
    const { endpoints, controls, devices, folders, raises, scripts } = readsOf(file.automation!);
    const problems: AutomationProblem[] = [];
    if (raises.length && !(await mayRaise(access))) problems.push({ message: `its owner may not raise events: only the administrator writes ${EVENTS_NODE_PATH}` });
    for (const endpoint of endpoints) {
      if (!(await endpointState(vfs, access, endpoint)).readable) problems.push({ message: `its owner may not read ${endpoint}, or there is no such endpoint` });
    }
    for (const endpoint of controls) {
      if (!(await endpointState(vfs, access, endpoint)).writable) problems.push({ message: `its owner may not write ${endpoint}, or there is no such control` });
    }
    for (const device of devices) {
      if (!(await vfs.get(access, `/dev/${device}`).catch(() => undefined))) problems.push({ message: `its owner may not see the device ${device}, or there is none` });
    }
    for (const folder of folders) {
      if (!(await folderReadable(vfs, access, folder))) problems.push({ message: `its owner may not read the folder ${folder}, or there is none` });
    }
    for (const script of scripts) {
      const problem = await scriptProblem(vfs, access, file.name, script);
      if (problem) problems.push({ message: problem });
    }
    return problems;
  };

  /** Whether `access` may raise events: write `/dev/events`. */
  const mayRaise = async (access: Access): Promise<boolean> => {
    const node = await vfs.get(ADMIN_ACCESS, EVENTS_NODE_PATH).catch(() => undefined);
    return node !== undefined && verifyAccess(access, node.props, 'w');
  };

  /**
   * What a starting automation takes over from its state file. One changed since the file was written
   * takes over what still holds for its nodes, as one changed while it runs does; nothing when the
   * graph it had can no longer be read.
   */
  const readKept = async (name: string, spec: AutomationSpec, automation: Automation): Promise<Partial<HandedOver>> => {
    try {
      const file: Kept & { spec?: AutomationSpec } | Kept['deadlines'] = JSON.parse(await readText(vfs, ADMIN_ACCESS, statePath(name)));
      // 0.6.1 and older kept the deadlines alone.
      if (Array.isArray(file)) return { deadlines: file };
      const { spec: before, ...kept } = file;
      // 0.6.2-dev.5 and older did not keep the graph.
      if (!before || fingerprint(before) === fingerprint(spec)) return kept;
      const was = readAutomation(before).automation;
      return was ? handedOver(kept, was, automation, Date.now()) : {};
    } catch {
      return {};
    }
  };

  const saveKept = async (run: Run) => {
    const kept: StateFile = { ...run.engine.keeps(), spec: run.file.spec! };
    const text = JSON.stringify(kept);
    if (text === run.saved) return;
    run.saved = text;
    const path = statePath(run.file.name);
    if (run.file.module) await vfs.ensure(ADMIN_ACCESS, 'directory', MODULE_STATE_DIR, run.file.module, { props: { mode: 0o700 } });
    await writeText(vfs, ADMIN_ACCESS, path, text, 0o600);
    // Stopped while this was written: the next load forgets it, unless the automation may run.
    if (!runs.has(run.file.name)) unclaimed.add(run.file.name);
  };

  /** Forget what an automation kept; a state file that could not be removed stays among the unclaimed, for the next load. */
  const forgetKept = async (name: string) => {
    const path = statePath(name);
    unclaimed.add(name);
    await vfs.unlink(ADMIN_ACCESS, path, parent(path)).catch(() => {});
    if (!(await vfs.exists(ADMIN_ACCESS, path).catch(() => true))) unclaimed.delete(name);
  };

  /** Stop an automation; `forget` what it keeps too when it stops for good, not for a restart. */
  const stopRun = async (name: string, forget = false) => {
    const run = runs.get(name);
    run?.engine.stop();
    for (const watch of run?.watches ?? []) await watch.unsubscribe().catch(() => {});
    runs.delete(name);
    if (!run) return;
    if (forget) await forgetKept(name);
    else unclaimed.add(name);
  };

  /** Start an automation: primed as its owner, with what the run before it kept. */
  const start = async (file: AutomationFile, owner: string, access: Access, key: string, kept: Partial<HandedOver>): Promise<Run> => {
    const run = { file, owner, access, key, hears: new Set<string>(), events: [] as string[], saved: '', watches: [] as Run['watches'] } as Run;
    run.engine = new AutomationEngine(file.name, file.automation!, {
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      now: Date.now,
      localTime,
      act: (_node, action) => act(run, action),
      link: (name: string, message: Message) => {
        for (const other of runs.values()) if (other.file.owner === run.file.owner) other.engine.link(name, message);
      },
      log: (entry) => void runLog(run, entry),
    });
    const { endpoints, controls, devices, folders, events } = run.engine.reads();
    run.hears = new Set([...endpoints, ...controls, ...devices]);
    run.events = events;
    const values = new Map<string, { value: AutomationValue; at: number }>();
    for (const endpoint of new Set([...endpoints, ...controls])) {
      const seed = await endpointState(vfs, access, endpoint);
      if (seed.value !== undefined && seed.at !== undefined) values.set(endpoint, { value: seed.value, at: seed.at });
    }
    run.engine.prime({ values, online: await onlineOf(vfs, access, devices) }, { ...kept, maxLateMs: STALE_MS });
    // As the run's owner, read again each event: the VFS passes on only what they may read now.
    for (const folder of folders) {
      const watch = await vfs.subscribe?.(() => run.access, (event) => {
        for (const each of fileEventsOf(folder, event)) run.engine.file(each);
      }, { pathPrefix: folder, recursive: false, nodeTypes: ['file'], eventTypes: ['created', 'updated', 'moved', 'deleted'] });
      if (watch) run.watches.push(watch);
    }
    return run;
  };

  /**
   * Read the automations and bring the engines in line: start what is new or changed, stop what is
   * gone, off or wrong. With `recheck`, the owners' rights of the unchanged ones are checked again.
   */
  const load = async (recheck = false) => {
    if (recheck) users.forget();
    const files = await readAutomationFiles(vfs, ADMIN_ACCESS);
    const next = new Map<string, AutomationProblem[]>();
    for (const file of files) {
      const problems = [...file.problems];
      const was = runs.get(file.name);
      if (!file.enabled || problems.length || !file.automation) {
        await stopRun(file.name, true);
        if (unclaimed.has(file.name)) await forgetKept(file.name);
        next.set(file.name, problems);
        continue;
      }
      const key = `${file.owner}:${fingerprint(file.spec!)}`;
      if (was && was.key === key && !recheck) {
        was.file = file;
        next.set(file.name, []);
        continue;
      }
      try {
        const owner = file.module ? 'admin' : await users.nameOf(file.owner);
        const access = file.owner === ADMIN_ACCESS.uid ? ADMIN_ACCESS : await accessOfUser(vfs, ADMIN_ACCESS, owner);
        const denied = await rights(file, access);
        if (denied.length) {
          await stopRun(file.name, true);
          next.set(file.name, denied);
          continue;
        }
        if (was && was.key === key) {
          was.file = file;
          was.access = access;
          next.set(file.name, []);
          continue;
        }
        const kept = was ? was.engine.handOver(file.automation) : await readKept(file.name, file.spec!, file.automation);
        await stopRun(file.name);
        const run = await start(file, owner, access, key, kept);
        runs.set(file.name, run);
        unclaimed.delete(file.name);
        if (caughtUp) run.engine.caughtUp();
        next.set(file.name, []);
        await log(`${file.name}: ${was ? 'changed, started again' : 'started'}, as ${owner}`);
      } catch (error) {
        await stopRun(file.name, true);
        next.set(file.name, [{ message: error instanceof Error ? error.message : String(error) }]);
      }
    }
    for (const name of [...runs.keys()]) {
      if (!next.has(name)) {
        await stopRun(name, true);
        await log(`${name}: gone, stopped`);
      }
    }
    for (const name of [...unclaimed]) {
      // One whose file is there and could not be read is not gone.
      if (!next.has(name) && !(await vfs.exists(ADMIN_ACCESS, automationPath(name)).catch(() => true))) await forgetKept(name);
    }
    const held = [...next].filter(([, problems]) => problems.length);
    if (held.length && !recheck) await log(`not run: ${held.map(([name, problems]) => `${name}: ${problems[0].message}`).join('; ')}`);
    known = next;
    await bindEvents();
  };

  /** The events queue's keys: those of the events a running automation listens for, none while none does. */
  let bound: string | undefined;
  const bindEvents = async () => {
    const keys = eventKeys([...runs.values()].flatMap((run) => run.events));
    if (JSON.stringify(keys) === bound) return;
    await vfs.update(cmd.access, AUTOMATION_EVENTS_QUEUE, { attrs: { routingKeys: keys } });
    bound = JSON.stringify(keys);
    await log(keys.length ? `listening for events on ${keys.join(', ')}` : 'listening for no events');
  };

  /** An event to every automation listening for it whose owner may read the node it is about. */
  const hearEvent = async (fact: FactEvent & { source?: string }) => {
    if (fact.source === RAISED_BY) return;
    const quiet = fact.at < startedAt - STALE_MS;
    const readable = new Map<number, boolean>();
    for (const run of runs.values()) {
      if (!run.events.some((pattern) => eventMatches(pattern, fact.type))) continue;
      let may = readable.get(run.file.owner);
      if (may === undefined) {
        const node = await vfs.get(run.access, fact.subject).catch(() => undefined);
        may = node !== undefined && verifyAccess(run.access, node.props, 'r');
        readable.set(run.file.owner, may);
      }
      if (may) run.engine.handleEvent(fact, { quiet });
    }
  };

  let reload: ReturnType<typeof setTimeout> | undefined;
  let scriptsChanged = false;
  const watch = (dir: string) =>
    vfs.subscribe?.(() => cmd.access, (event) => {
      // A change below an automation's file is to its scripts, which its rights are checked on.
      if (`${event.path} ${'fromPath' in event ? event.fromPath ?? '' : ''}`.includes('.yaml/')) scriptsChanged = true;
      clearTimeout(reload);
      reload = setTimeout(() => {
        const recheck = scriptsChanged;
        scriptsChanged = false;
        load(recheck).catch((error) => log(`reading the automations: ${error}`));
      }, RELOAD_DELAY_MS);
    }, { pathPrefix: dir });
  const subscriptions = [await watch(AUTOMATIONS_DIR), await watch(MODULE_AUTOMATIONS_DIR)];

  const startedAt = Date.now();
  await load();
  setEngineState(state);
  const now = Date.now();
  for (const run of runs.values()) run.engine.tick(now);
  const clock = setInterval(() => {
    const at = Date.now();
    for (const run of runs.values()) run.engine.tick(at);
  }, TICK_MS);
  const recheck = setInterval(() => {
    load(true).catch((error) => log(`checking the automations again: ${error}`));
    virtual?.recheck().catch((error) => log(`checking the virtual devices again: ${error}`));
  }, RECHECK_MS);
  const save = setInterval(() => {
    for (const run of runs.values()) saveKept(run).catch((error) => log(`${run.file.name}: keeping its state: ${error}`));
  }, SAVE_MS);

  const abort = new AbortController();
  stopped.then(() => abort.abort());
  let queue: ResourceHandleIf | undefined;
  let eventsQueue: ResourceHandleIf | undefined;
  const hearing = (async () => {
    eventsQueue = await vfs.open(cmd.access, AUTOMATION_EVENTS_QUEUE, { mode: 'r+' });
    while (!stopping) {
      const bytes = await eventsQueue.read(1, abort.signal);
      if (bytes.length === 0) continue;
      try {
        const fact = factOf(JSON.parse(decoder.decode(bytes)));
        if (fact) await hearEvent(fact);
      } catch (error) {
        await log(`an event it could not read: ${error}`);
      }
      await eventsQueue.write(encoder.encode('ack\n'));
    }
  })().catch((error) => log(`reading events: ${error}`));
  try {
    queue = await vfs.open(cmd.access, AUTOMATIONS_QUEUE, { mode: 'r+' });
    let waiting = await queue.size();
    while (!stopping) {
      if (!caughtUp && waiting-- <= 0) {
        caughtUp = true;
        for (const run of runs.values()) run.engine.caughtUp();
      }
      const bytes = await queue.read(1, abort.signal);
      if (bytes.length === 0) continue;
      try {
        const event = eventOf(JSON.parse(decoder.decode(bytes)));
        if (event) {
          await virtual?.handle(event);
          const key = event.endpoint === undefined ? event.device : `${event.device}/${event.endpoint}`;
          const quiet = event.retained === true || event.at < startedAt - STALE_MS;
          for (const run of runs.values()) if (run.hears.has(key)) run.engine.handle(event, { quiet });
        }
      } catch (error) {
        await log(`a message it could not read: ${error}`);
      }
      await queue.write(encoder.encode('ack\n'));
    }
  } finally {
    clearInterval(clock);
    clearInterval(recheck);
    clearInterval(save);
    clearTimeout(reload);
    for (const run of runs.values()) await saveKept(run).catch(() => {});
    for (const name of [...runs.keys()]) await stopRun(name);
    await virtual?.stop();
    for (const subscription of subscriptions) await subscription?.unsubscribe().catch(() => {});
    await queue?.close().catch(() => {});
    await hearing;
    await eventsQueue?.close().catch(() => {});
    setEngineState(undefined);
    await log('stopped');
  }
};

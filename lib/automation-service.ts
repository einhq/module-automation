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
 * just before it runs: held back as well while anyone but the owner may change it. One whose rights
 * could not be read, for an error that does not say it lacks them, runs on as it is until the next
 * check, and starts at a later one with what it kept when it did not run, told then what was said
 * meanwhile, which its state file holds too, however the service ends before that, but for the last of it when it is killed. An event about a node that could not be read is tried again until it is too old to act on. An event an automation raised
 * reaches pipelines, not automations, so two cannot set each other off for ever.
 *
 * A file whose change does not change how it runs (a node moved, a label) keeps its engine and
 * timers. A changed one starts from where the run before it was (`handedOver`), and when the service starts every
 * one does so from its state file, whether it was changed meanwhile or not. All that waited in the queues is gathered first, and then
 * lived through by all of them together (`AutomationEngine.catchUp`). A state file is written every few seconds
 * when it changed, and before an action: one that was begun is not begun again, however the service ended. What one kept is forgotten when it is turned off, removed or
 * made invalid, while the service is stopped too; one held back for its owner's rights as the service
 * starts keeps it until it may run. A module's runs on, and keeps it, while its link in
 * `/etc/automations.d` leads nowhere, as in the middle of its module's update.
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
  eventTypeMatches,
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
  automationGone,
  endpointState,
  folderReadable,
  localTime,
  onlineOf,
  orNone,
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
  type FactEvent,
  type FileEvent,
  handedOver,
  type Kept,
  keptBefore,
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
/**
 * How long after a reading in which an automation could not be told of or started, once, twice in a
 * row and so on, the next one is: soon, since a deadline is dropped once it is `STALE_MS` late. After
 * these it waits for the check each minute.
 */
const RETRY_MS = [5000, 10_000, 20_000, 40_000];
/** How often what the automations keep over a restart is written to their state files, when it changed. */
const SAVE_MS = 5000;
/**
 * How much of a state file of one that has yet to start is written each `SAVE_MS`, in characters: one of twice that
 * is written half as often. One kept every message grows to some megabytes, and all of it is written each time.
 */
const SAVE_CHARS = 100_000;
/** What was said or due this long before an automation started moves state but acts on nothing. */
const STALE_MS = 60_000;
/** How long an automation that is stopped or changed is given to finish what it is doing. */
const FINISH_MS = 2000;
/** The most messages kept for an automation that has yet to start (`Waiting`); past this the oldest is dropped. */
const TOLD_MAX = 10_000;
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

/**
 * The state file of one that had yet to start when the service ended: what it held before, if anything, and
 * what the automation is to be told on top of it. 0.6.3-dev.37 and older wrote no `told`.
 */
type WaitingFile = Partial<StateFile> & { told?: Told[] };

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
  /** Whether the last write of its state file failed. */
  unsaved?: boolean;
  /** Its file nodes' folders, watched as its owner. */
  watches: { unsubscribe(): Promise<void> }[];
};

/** A message kept for an automation that has yet to start, with when it came, in ms. */
type Told =
  & { came: number; quiet?: boolean }
  & ({ event: DeviceEvent } | { fact: FactEvent } | { link: string; owner: number; message: Message });

/** An automation that is being started, or could not be yet, and what was said meanwhile that it is told once it starts. */
type Waiting = {
  /** Undefined while its file has not been read, as `hears` is: it is kept everything then. */
  owner?: number;
  /** As in `Run`. */
  hears?: Set<string>;
  events: string[];
  told: Told[];
  /** Whether `told` begins with what its state file held of it (`takeUp`), or that is of no more use. */
  takenUp?: boolean;
  /** Whether there is more to tell than its state file has. */
  unsaved?: boolean;
  /** When that may be written next, in ms: at once when undefined, and not again while it is being written. */
  saveAt?: number;
  /** How long the text last written, or tried to be, was, in characters. */
  size?: number;
  /** Whether the last write of it failed. */
  failed?: boolean;
};

/** Whether a run's automation has a node of `type`. */
const hasNode = ({ file }: Run, type: string): boolean => [...file.automation!.nodes.values()].some((node) => node.type === type);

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

/** What a message is heard by: `<device>/<endpoint>`, or the device that came or went. */
const keyOf = ({ device, endpoint }: DeviceEvent): string => endpoint === undefined ? device : `${device}/${endpoint}`;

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
  /** Whether what waited in the queues when the service started has been handed on. */
  let caughtUp = false;
  /** The running automations whose files could not be read the last time, though they are not gone. */
  const away = new Set<string>();
  /** The automations whose rights, or what they start from, could not be read the last time, and how many times in a row. */
  let untold = new Map<string, number>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** What the runs kept that ended for a changed one which then did not start: newer than their state files, which may not have been written. */
  const left = new Map<string, string>();
  /** The automations that are being started or are tried again, by name; none of them runs. */
  const waiting = new Map<string, Waiting>();
  /** How many times in a row an automation's state file could not be read. */
  const unread = new Map<string, number>();
  /** The last write or removal of each automation's state file that is not done yet, by name. */
  const writing = new Map<string, Promise<void>>();
  /** Every automation read, with why it does not run, and those of `away`. */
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

  /** The runs that a link may have told `run` something from, which they are not to say again. */
  const toldBy = (run: Run): Run[] =>
    hasNode(run, 'link-in') ? [...runs.values()].filter((other) => other !== run && other.file.owner === run.file.owner && hasNode(other, 'link-out')) : [];

  const act = async (run: Run, action: Action) => {
    // Killed from here on, it goes on from after this action.
    await Promise.all([run, ...toldBy(run)].map((each) => saveKept(each).catch((error) => log(`${each.file.name}: keeping its state: ${error}`))));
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

  /**
   * Why an automation may not run with its owner's rights, none when it may. Throws when some could not
   * be read, unless another is lacking for certain.
   */
  const rights = async (file: AutomationFile, access: Access): Promise<AutomationProblem[]> => {
    const { endpoints, controls, devices, folders, raises, scripts } = readsOf(file.automation!);
    const problems: AutomationProblem[] = [];
    const errors: unknown[] = [];
    const check = async (problem: () => Promise<string | false | undefined>) => {
      try {
        const message = await problem();
        if (message) problems.push({ message });
      } catch (error) {
        errors.push(error);
      }
    };
    if (raises.length) await check(async () => !(await mayRaise(access)) && `its owner may not raise events: only the administrator writes ${EVENTS_NODE_PATH}`);
    for (const endpoint of endpoints) {
      await check(async () => !(await endpointState(vfs, access, endpoint)).readable && `its owner may not read ${endpoint}, or there is no such endpoint`);
    }
    for (const endpoint of controls) {
      await check(async () => !(await endpointState(vfs, access, endpoint)).writable && `its owner may not write ${endpoint}, or there is no such control`);
    }
    for (const device of devices) {
      await check(async () => !(await orNone(vfs.get(access, `/dev/${device}`))) && `its owner may not see the device ${device}, or there is none`);
    }
    for (const folder of folders) {
      await check(async () => !(await folderReadable(vfs, access, folder)) && `its owner may not read the folder ${folder}, or there is none`);
    }
    for (const script of scripts) await check(() => scriptProblem(vfs, access, file.name, script));
    if (errors.length && !problems.length) throw errors[0];
    return problems;
  };

  /** Whether `access` may raise events: write `/dev/events`. */
  const mayRaise = async (access: Access): Promise<boolean> => {
    const node = await orNone(vfs.get(ADMIN_ACCESS, EVENTS_NODE_PATH));
    return node !== undefined && verifyAccess(access, node.props, 'w');
  };

  /**
   * What a starting automation takes over from the run before it (`left`), or its state file. One
   * changed since then takes over what still holds for its nodes, as one changed while it runs does;
   * nothing when the graph it had can no longer be made out. Throws when the file is there and could
   * not be read, until it has failed so often that the automation is better started without it. What the
   * file says it is to be told is told before what was said since (`takeUp`).
   */
  const readKept = async (name: string, spec: AutomationSpec, automation: Automation): Promise<Kept | undefined> => {
    let text = left.get(name);
    try {
      text ??= await orNone(readText(vfs, ADMIN_ACCESS, statePath(name)));
    } catch (error) {
      const times = (unread.get(name) ?? 0) + 1;
      unread.set(name, times);
      if (times <= RETRY_MS.length) throw error;
    }
    unread.delete(name);
    if (text === undefined) return undefined;
    try {
      const file = JSON.parse(text);
      takeUp(name, file);
      if (!file.spec || fingerprint(file.spec) === fingerprint(spec)) return keptBefore(file, automation);
      const was = readAutomation(file.spec).automation;
      return was && handedOver(keptBefore(file, was), was, automation);
    } catch {
      return undefined;
    }
  };

  /** What a run keeps, as its state file holds it. */
  const keptText = (run: Run): string => JSON.stringify({ ...run.engine.keeps(), spec: run.file.spec! } satisfies StateFile);

  /** What of it tells whether there is anything to write: not the time alone. */
  const newsOf = (text: string): string => JSON.stringify({ ...JSON.parse(text), at: 0, ticked: 0 });

  const writeKept = async (name: string, text: string) => {
    const [module, inModule] = name.split('/');
    if (inModule) await vfs.ensure(ADMIN_ACCESS, 'directory', MODULE_STATE_DIR, module, { props: { mode: 0o700 } });
    await writeText(vfs, ADMIN_ACCESS, statePath(name), text, 0o600);
  };

  /** Write or remove an automation's state file once what was asked for before on it is done. */
  const inTurn = (name: string, write: () => Promise<void>): Promise<void> => {
    const written = (writing.get(name) ?? Promise.resolve()).then(write);
    const done: Promise<void> = written.catch(() => {}).then(() => {
      if (writing.get(name) === done) writing.delete(name);
    });
    writing.set(name, done);
    return written;
  };

  /** Write what a run keeps (`keptText`), when that changed or `always`. */
  const saveKept = (run: Run, always = false): Promise<void> => inTurn(run.file.name, () => writeRun(run, always));

  const writeRun = async (run: Run, always: boolean) => {
    const text = keptText(run);
    const news = newsOf(text);
    if (news === run.saved && !always) return;
    await writeKept(run.file.name, text);
    run.saved = news;
    run.unsaved = false;
    // Stopped while this was written: the next load forgets it, unless the automation may run.
    if (!runs.has(run.file.name)) unclaimed.add(run.file.name);
  };

  /** Put what an automation's state file says it is to be told before what was said since, once. */
  const takeUp = (name: string, { told }: WaitingFile) => {
    const waits = waiting.get(name);
    if (!waits || waits.takenUp) return;
    waits.takenUp = true;
    if (Array.isArray(told)) waits.told.unshift(...told);
    waits.told.splice(0, waits.told.length - TOLD_MAX);
  };

  /** Write what an automation that has yet to start is to be told into its state file, beside what it kept. */
  const saveWaiting = async (name: string): Promise<void> => {
    const waits = waiting.get(name);
    // One that still runs, or has started, writes the file itself.
    if (!waits || runs.has(name)) return;
    waits.saveAt = Infinity;
    try {
      await inTurn(name, () => writeWaiting(name, waits));
      waits.failed = false;
    } catch (error) {
      waits.unsaved = true;
      throw error;
    } finally {
      waits.saveAt = Date.now() + SAVE_MS * Math.max(1, (waits.size ?? 0) / SAVE_CHARS);
    }
  };

  /** Write it, unless it started meanwhile or there is nothing to keep. */
  const writeWaiting = async (name: string, waits: Waiting): Promise<void> => {
    const waitsStill = () => waiting.get(name) === waits && !runs.has(name);
    if (!waitsStill()) return;
    const before = left.get(name) ?? await orNone(readText(vfs, ADMIN_ACCESS, statePath(name)));
    if (!waitsStill()) return;
    let file: WaitingFile = {};
    try {
      const read = JSON.parse(before ?? '{}');
      // 0.6.1 and older wrote the deadlines alone.
      file = Array.isArray(read) ? { deadlines: read } as WaitingFile : read;
    } catch {
      // Nothing can be made of it, at the start either.
    }
    takeUp(name, file);
    waits.unsaved = false;
    if (!waits.told.length && !left.has(name)) return;
    const text = JSON.stringify({ ...file, told: waits.told } satisfies WaitingFile);
    waits.size = text.length;
    // From here on there is a file to forget.
    unclaimed.add(name);
    // Those that said some of it over a link first: started from before they did, they would say it again.
    const owners = new Set(waits.told.flatMap((each) => 'link' in each ? [each.owner] : []));
    const said = [...runs.values()].filter((run) => owners.has(run.file.owner) && hasNode(run, 'link-out'));
    await Promise.all(said.map((run) => saveKept(run).catch((error) => log(`${run.file.name}: keeping its state: ${error}`))));
    await writeKept(name, text);
  };

  /** Forget what an automation kept; a state file that could not be removed stays among the unclaimed, for the next load. */
  const forgetKept = async (name: string) => {
    const path = statePath(name);
    left.delete(name);
    unclaimed.add(name);
    await inTurn(name, async () => {
      await vfs.unlink(ADMIN_ACCESS, path, parent(path)).catch(() => {});
      if (!(await vfs.exists(ADMIN_ACCESS, path).catch(() => true))) unclaimed.delete(name);
      // What one that is tried again is to be told went with it.
      const waits = waiting.get(name);
      if (waits) waits.unsaved = true;
    });
  };

  /** Give what a run is doing a while to be done, so that what follows on it is kept. */
  const finish = async (run: Run) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run.engine.idle(), new Promise<void>((resolve) => timer = setTimeout(resolve, FINISH_MS))]);
    clearTimeout(timer);
  };

  /** End a run: its timers, and its watches on folders. */
  const halt = async (run: Run) => {
    run.engine.stop();
    for (const watch of run.watches) await watch.unsubscribe().catch(() => {});
  };

  /** Stop an automation; `forget` what it keeps too when it stops for good, not for a restart. */
  const stopRun = async (name: string, forget = false) => {
    const run = runs.get(name);
    if (!run) return;
    await halt(run);
    runs.delete(name);
    if (forget) await forgetKept(name);
    else unclaimed.add(name);
  };

  /** Keep from now on what is said for the automation of `file`, until it starts; what was kept already stays. */
  const keepFor = (file: AutomationFile) => {
    const { endpoints, controls, devices, events } = readsOf(file.automation!);
    const waits: Waiting = waiting.get(file.name) ?? { events, told: [] };
    const hears = new Set([...endpoints, ...controls, ...devices]);
    // A run has been told what its state file held, so of one that has ended (`left`) there is nothing to take up.
    waiting.set(file.name, Object.assign(waits, { owner: file.owner, hears, events, takenUp: waits.takenUp || left.has(file.name) }));
  };

  const tell = (waits: Waiting, message: Told) => {
    waits.told.push(message);
    if (waits.told.length > TOLD_MAX) waits.told.shift();
    waits.unsaved = true;
  };

  /** Whether `access` may read the node an event is about. Throws when that could not be read. */
  const mayHear = async (access: Access, subject: string): Promise<boolean> => {
    const node = await orNone(vfs.get(access, subject));
    return node !== undefined && verifyAccess(access, node.props, 'r');
  };

  const hearsOf = ({ events }: { events: string[] }, { type }: FactEvent): boolean => events.some((pattern) => eventTypeMatches(pattern, type));

  /** Tell a run that has just been primed what was said while it waited to start. */
  const tellRun = (run: Run, told: Told[], mayHearOf: Map<string, boolean>) => {
    for (const each of told) {
      const { quiet } = each;
      try {
        if ('event' in each) {
          if (run.hears.has(keyOf(each.event))) run.engine.handle(each.event, { quiet });
        } else if ('fact' in each) {
          if (hearsOf(run, each.fact) && mayHearOf.get(each.fact.subject)) run.engine.handleEvent(each.fact, { quiet });
        } else if (each.owner === run.file.owner) run.engine.link(each.link, each.message);
      } catch (error) {
        void log(`${run.file.name}: a message it could not take: ${error}`);
      }
    }
  };

  /**
   * Start an automation: primed as its owner, with what the run before it kept, then told what was said
   * since it began to wait (`keepFor`), and one of `runs` from then on. Throws when a node
   * it starts from could not be read, what was kept left as it is; that is forgotten when priming fails,
   * which it may be the cause of.
   */
  const start = async (file: AutomationFile, owner: string, access: Access, key: string, kept?: Kept): Promise<void> => {
    const run = { file, owner, access, key, hears: new Set<string>(), events: [] as string[], saved: '', watches: [] as Run['watches'] } as Run;
    run.engine = new AutomationEngine(file.name, file.automation!, {
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
      now: Date.now,
      localTime,
      act: (_node, action) => act(run, action),
      // The command lines of a service that stops are ended, and one begun by then would be lost.
      mayAct: () => !stopping,
      link: (name: string, message: Message, quiet: boolean) => {
        for (const other of runs.values()) if (other.file.owner === run.file.owner) other.engine.link(name, message, quiet);
        for (const other of waiting.values()) {
          if (other.owner === undefined || other.owner === run.file.owner) tell(other, { came: Date.now(), link: name, owner: run.file.owner, message });
        }
      },
      log: (entry) => void runLog(run, entry),
    });
    const { endpoints, controls, devices, folders, events } = run.engine.reads();
    run.hears = new Set([...endpoints, ...controls, ...devices]);
    run.events = events;
    const values = new Map<string, { value: AutomationValue; at: number }>();
    const { told } = waiting.get(file.name)!;
    /** By the node an event it was told is about: whether its owner may hear of it. */
    const mayHearOf = new Map<string, boolean>();
    let online: Map<string, boolean>;
    let primed = false;
    // All that may fail comes before priming, which carries out what was due: tried again, it would do so twice.
    try {
      // As the run's owner, read again each event: the VFS passes on only what they may read now.
      for (const folder of folders) {
        const watch = await vfs.subscribe?.(() => run.access, (event) => {
          if (primed) { for (const each of fileEventsOf(folder, event)) run.engine.file(each); }
        }, { pathPrefix: folder, recursive: false, nodeTypes: ['file'], eventTypes: ['created', 'updated', 'moved', 'deleted'] });
        if (watch) run.watches.push(watch);
      }
      for (const endpoint of new Set([...endpoints, ...controls])) {
        const seed = await endpointState(vfs, access, endpoint);
        if (seed.value !== undefined && seed.at !== undefined) values.set(endpoint, { value: seed.value, at: seed.at });
      }
      online = await onlineOf(vfs, access, devices);
      // Last, and with nothing awaited after it: more may be told meanwhile.
      for (const each of told) {
        if (!('fact' in each) || !hearsOf(run, each.fact) || mayHearOf.has(each.fact.subject)) continue;
        try {
          mayHearOf.set(each.fact.subject, await mayHear(access, each.fact.subject));
        } catch (error) {
          // It holds back the start for the first tries alone, and not when it is too old to act on: it is not heard then.
          if (each.came >= Date.now() - STALE_MS && (untold.get(file.name) ?? 0) < RETRY_MS.length) throw error;
        }
      }
    } catch (error) {
      await halt(run);
      throw error;
    }
    try {
      run.engine.prime({ values, online }, { kept, maxLateMs: STALE_MS });
      primed = true;
    } catch (error) {
      // Partly primed, it has timers, and nothing else would stop them.
      await halt(run);
      await forgetKept(file.name);
      throw error;
    }
    runs.set(file.name, run);
    waiting.delete(file.name);
    left.delete(file.name);
    unclaimed.delete(file.name);
    tellRun(run, told, mayHearOf);
    if (caughtUp) run.engine.caughtUp();
  };

  /**
   * Read the automations and bring the engines in line: start what is new or changed, stop what is
   * gone, off or wrong; one that could not be read and is not gone, or whose rights could not, runs on
   * as it is. What could not be told or started is read again after `RETRY_MS`. With `recheck`, the
   * owners' rights of the unchanged ones are checked again. Only through `load`, which keeps two of
   * these apart: each goes by the runs it finds, and changes them.
   */
  const readAll = async (recheck: boolean) => {
    if (recheck) users.forget();
    const files = await readAutomationFiles(vfs, ADMIN_ACCESS);
    const next = new Map<string, AutomationProblem[]>();
    const failed = new Map<string, number>();
    /** Count a failure, and say how many it makes in a row. */
    const fail = (name: string): number => {
      const times = (untold.get(name) ?? 0) + 1;
      failed.set(name, times);
      return times;
    };
    for (const file of files) {
      // The rest wait for the next start, and are not gone.
      if (stopping) return;
      const problems = [...file.problems];
      const was = runs.get(file.name);
      if (!file.enabled || problems.length || !file.automation) {
        await stopRun(file.name, true);
        waiting.delete(file.name);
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
      if (!was) keepFor(file);
      try {
        const owner = file.owner === ADMIN_ACCESS.uid ? 'admin' : await users.nameOf(file.owner);
        const access = file.owner === ADMIN_ACCESS.uid ? ADMIN_ACCESS : owner && await accessOfUser(vfs, ADMIN_ACCESS, owner);
        // What it may do now, whether all it needs could be read or not.
        if (was && access && was.file.owner === file.owner) was.access = access;
        const denied = access ? await rights(file, access) : [{ message: `its owner, ${file.owner}, has no account` }];
        if (!owner || !access || denied.length) {
          await stopRun(file.name, true);
          next.set(file.name, denied);
          continue;
        }
        if (was && was.key === key) {
          was.file = file;
          next.set(file.name, []);
          continue;
        }
        // Should it not start, the next reading takes it up from there.
        if (was) {
          await finish(was);
          left.set(file.name, keptText(was));
          keepFor(file);
        }
        const kept = was ? was.engine.handOver(file.automation) : await readKept(file.name, file.spec!, file.automation);
        await stopRun(file.name);
        await start(file, owner, access, key, kept);
        next.set(file.name, []);
        await log(`${file.name}: ${was ? 'changed, started again' : 'started'}, as ${owner}`);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        // The accounts may have changed since they were listed.
        users.forget();
        // The version from before a change goes on only for the same owner, and with the rights it needs itself.
        if (was && was.key !== key && runs.has(file.name)) {
          const lacks = was.file.owner !== file.owner || (await rights(was.file, was.access).catch(() => [])).length > 0;
          if (lacks) {
            left.set(file.name, keptText(was));
            keepFor(file);
            await stopRun(file.name);
          }
        }
        const runsOn = runs.has(file.name);
        if (fail(file.name) === 1) await log(`${file.name}: what it runs with could not be read, ${runsOn ? 'runs on as it was' : 'not started yet'}: ${why}`);
        // What was set aside is of no use while the run it is of goes on, which is told all itself.
        if (runsOn) {
          left.delete(file.name);
          waiting.delete(file.name);
        }
        if (left.has(file.name)) await saveWaiting(file.name).catch((error) => log(`${file.name}: keeping its state: ${error}`));
        // One that runs on unchanged needs no one's eye.
        const problem = !runsOn ? 'it could not be started' : was?.key === key ? undefined : 'it runs as it was before it was changed, which could not be started';
        next.set(file.name, problem ? [{ message: `${problem}, and is tried again: ${why}` }] : []);
      }
    }
    for (const name of [...runs.keys()]) {
      if (next.has(name)) {
        away.delete(name);
        continue;
      }
      if (await automationGone(vfs, name)) {
        await stopRun(name, true);
        away.delete(name);
        await log(`${name}: gone, stopped`);
      } else {
        if (!away.has(name)) await log(`${name}: its file could not be read, runs on as it was`);
        away.add(name);
        next.set(name, []);
      }
    }
    for (const name of new Set([...unclaimed, ...waiting.keys()])) {
      if (next.has(name)) continue;
      if (await automationGone(vfs, name)) {
        waiting.delete(name);
        await forgetKept(name);
      } else {
        fail(name);
        if (!waiting.has(name)) waiting.set(name, { events: ['#'], told: [] });
      }
    }
    // What was off, held back or gone by now is told nothing of the time before it starts again, but for what
    // its state file has of it.
    for (const name of [...waiting.keys()]) if (!failed.has(name)) waiting.delete(name);
    untold = failed;
    const waits = [...failed.values()].flatMap((times) => RETRY_MS[times - 1] ?? []);
    clearTimeout(retry);
    if (waits.length && !stopping) {
      retry = setTimeout(() => void load(true).catch((error) => log(`reading the automations again: ${error}`)), Math.min(...waits));
    }
    const held = [...next].filter(([name, problems]) => problems.length && !runs.has(name));
    if (held.length && !recheck) await log(`not run: ${held.map(([name, problems]) => `${name}: ${problems[0].message}`).join('; ')}`);
    known = next;
    await bindEvents();
  };

  /** Ends when every reading asked for so far has, whether it failed or not. */
  let loaded: Promise<void> = Promise.resolve();
  /** Read the automations (`readAll`) once the readings asked for before have ended; none begins once the service stops. */
  const load = (recheck = false): Promise<void> => {
    const reading = loaded.then(() => stopping ? undefined : readAll(recheck));
    loaded = reading.catch(() => {});
    return reading;
  };

  /** The events queue's keys: those of the events an automation that runs or is tried again listens for, none while none does. */
  let bound: string | undefined;
  const bindEvents = async () => {
    const keys = eventKeys([...runs.values(), ...waiting.values()].flatMap(({ events }) => events));
    if (JSON.stringify(keys) === bound) return;
    await vfs.update(cmd.access, AUTOMATION_EVENTS_QUEUE, { attrs: { routingKeys: keys } });
    bound = JSON.stringify(keys);
    await log(keys.length ? `listening for events on ${keys.join(', ')}` : 'listening for no events');
  };

  /** The queues whose messages from before the start have yet to be handed on. */
  const waitsFor = new Set(['devices', 'events']);
  /** A queue has handed those on; once both have, the automations live through them together. */
  const handedOn = (queue: 'devices' | 'events') => {
    waitsFor.delete(queue);
    if (caughtUp || waitsFor.size) return;
    caughtUp = true;
    AutomationEngine.catchUp([...runs.values()].map(({ engine }) => engine));
  };
  /** Whether what was said at `at` is too old for one that has caught up to act on. One that has yet to judges it itself. */
  const isOld = (at: number) => caughtUp && at < startedAt - STALE_MS;

  /**
   * An event to every automation listening for it whose owner may read the node it is about. One about a
   * node that could not be read is tried again until it is too old to act on, those after it waiting
   * meanwhile, and then goes to those of whom it could be told. False when the service stopped before that.
   */
  const hearEvent = async (fact: FactEvent & { source?: string }): Promise<boolean> => {
    if (fact.source === RAISED_BY) return true;
    const came = Date.now();
    const quiet = isOld(fact.at);
    let readable: Map<number, boolean>;
    let failure: { error: unknown } | undefined;
    while (true) {
      readable = new Map();
      failure = undefined;
      for (const run of runs.values()) {
        if (!hearsOf(run, fact) || readable.has(run.file.owner)) continue;
        try {
          readable.set(run.file.owner, await mayHear(run.access, fact.subject));
        } catch (error) {
          failure = { error };
        }
      }
      if (!failure || Date.now() + RETRY_MS[0] > Math.min(fact.at, came) + STALE_MS) break;
      await pause(RETRY_MS[0]);
      if (stopping) return false;
    }
    for (const run of runs.values()) if (hearsOf(run, fact) && readable.get(run.file.owner)) run.engine.handleEvent(fact, { quiet });
    for (const each of waiting.values()) if (hearsOf(each, fact)) tell(each, { came, quiet, fact });
    if (failure) await log(`${fact.type} about ${fact.subject} is not heard by all, the node could not be read: ${failure.error}`);
    return true;
  };

  /** Wait `ms`, or until the service stops. */
  const pause = async (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([new Promise<void>((resolve) => timer = setTimeout(resolve, ms)), stopped]);
    clearTimeout(timer);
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
  const subscriptions: Awaited<ReturnType<typeof watch>>[] = [];
  const intervals: ReturnType<typeof setInterval>[] = [];
  /** Whether the check of rights each minute is under way: one that takes longer is not asked for again meanwhile. */
  let rechecking = false;

  const startedAt = Date.now();
  const abort = new AbortController();
  stopped.then(() => abort.abort());
  let queue: ResourceHandleIf | undefined;
  let eventsQueue: ResourceHandleIf | undefined;
  let hearing: Promise<unknown> | undefined;
  const hearEvents = async () => {
    eventsQueue = await vfs.open(cmd.access, AUTOMATION_EVENTS_QUEUE, { mode: 'r+' });
    let queued = await eventsQueue.size();
    while (!stopping) {
      if (queued-- <= 0) handedOn('events');
      const bytes = await eventsQueue.read(1, abort.signal);
      if (bytes.length === 0) continue;
      try {
        const fact = factOf(JSON.parse(decoder.decode(bytes)));
        // Not acknowledged, it is handed on again when the service starts.
        if (fact && !(await hearEvent(fact))) return;
      } catch (error) {
        await log(`an event it could not read: ${error}`);
      }
      await eventsQueue.write(encoder.encode('ack\n'));
    }
  };
  try {
    for (const dir of [AUTOMATIONS_DIR, MODULE_AUTOMATIONS_DIR]) subscriptions.push(await watch(dir));
    await load();
    setEngineState(state);
    const now = Date.now();
    for (const run of runs.values()) run.engine.tick(now);
    intervals.push(
      setInterval(() => {
        const at = Date.now();
        for (const run of runs.values()) run.engine.tick(at);
      }, TICK_MS),
      setInterval(() => {
        if (!rechecking) {
          rechecking = true;
          load(true).catch((error) => log(`checking the automations again: ${error}`)).finally(() => rechecking = false);
        }
        virtual?.recheck().catch((error) => log(`checking the virtual devices again: ${error}`));
      }, RECHECK_MS),
      setInterval(() => {
        for (const run of runs.values()) {
          saveKept(run).catch((error) => {
            if (!run.unsaved) log(`${run.file.name}: keeping its state: ${error}`);
            run.unsaved = true;
          });
        }
        const now = Date.now();
        for (const [name, waits] of waiting) {
          // One merely being started, or held back for its owner's rights, is not kept what is said meanwhile.
          if (!untold.has(name) || !waits.unsaved || now < (waits.saveAt ?? 0)) continue;
          saveWaiting(name).catch((error) => {
            if (!waits.failed) log(`${name}: keeping what it is to be told: ${error}`);
            waits.failed = true;
          });
        }
      }, SAVE_MS),
    );
    hearing = hearEvents().catch((error) => log(`reading events: ${error}`)).finally(() => !stopping && handedOn('events'));
    queue = await vfs.open(cmd.access, AUTOMATIONS_QUEUE, { mode: 'r+' });
    let queued = await queue.size();
    while (!stopping) {
      if (queued-- <= 0) handedOn('devices');
      const bytes = await queue.read(1, abort.signal);
      if (bytes.length === 0) continue;
      try {
        const event = eventOf(JSON.parse(decoder.decode(bytes)));
        if (event) {
          await virtual?.handle(event);
          const key = keyOf(event);
          const quiet = event.retained === true || isOld(event.at);
          for (const run of runs.values()) if (run.hears.has(key)) run.engine.handle(event, { quiet });
          for (const each of waiting.values()) if (each.hears?.has(key) ?? true) tell(each, { came: Date.now(), quiet, event });
        }
      } catch (error) {
        await log(`a message it could not read: ${error}`);
      }
      await queue.write(encoder.encode('ack\n'));
    }
  } finally {
    stopping = true;
    abort.abort();
    for (const interval of intervals) clearInterval(interval);
    clearTimeout(reload);
    const saveAll = async () => {
      for (const run of runs.values()) await saveKept(run, true).catch(() => {});
      for (const [name, text] of left) if (!waiting.has(name)) await inTurn(name, () => writeKept(name, text)).catch(() => {});
      for (const name of [...waiting.keys()]) await saveWaiting(name).catch((error) => log(`${name}: keeping what it is to be told: ${error}`));
    };
    // Before the wait too, which may outlast what the service is given to stop.
    await saveAll();
    // A reading under way may still start an automation, which is stopped below.
    await loaded;
    // Nor is an event let go of that those kept below do not have.
    await hearing;
    clearTimeout(retry);
    await Promise.all([...runs.values()].map(finish));
    // Stopped first, they do nothing that what is kept does not say.
    for (const run of runs.values()) run.engine.stop();
    await saveAll();
    for (const name of [...runs.keys()]) await stopRun(name);
    await virtual?.stop();
    for (const subscription of subscriptions) await subscription?.unsubscribe().catch(() => {});
    await queue?.close().catch(() => {});
    await eventsQueue?.close().catch(() => {});
    setEngineState(undefined);
    await log('stopped');
  }
};

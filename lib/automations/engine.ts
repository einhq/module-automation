/**
 * One automation running: messages flow from its inputs along its wires, each node doing what its
 * kind says, and its actions are handed to `act` one after another.
 *
 * A message is a value, where it came from (`topic`: an endpoint, a folder, `clock`, `button`, an
 * event's type) and when. Every node has one input; `and`, `or`, `math`, `aggregate`, `shell` and
 * `script` read the latest value of each node wired into them. A node that says true or false (compare, and, or, not, timer, held, between, online)
 * sends only when that changes, unless its `every` is set.
 *
 * Quiet: a message told as an old one (an MQTT broker's retained reading) moves every node's state
 * as if it had come, but runs no action. Timers count from when a reading came, not from when the
 * engine heard it.
 *
 * Over a restart nothing is worked out anew. What an engine `keeps` is the whole state of its nodes,
 * their waits and the time it had come to; the next one is put back there (`prime`), gathers what was
 * said since, and once it has all of it (`caughtUp`) lives through that time on a clock of its own:
 * what was said, the waits that ran out and the minutes that passed, each in its turn (`catchUp`). So
 * it ends where one that never stopped would be, but for the actions of longer ago than `maxLateMs`,
 * which are not done.
 *
 * A change of the automation (`handOver`) leaves the nodes that are told the same as before as they
 * are. Those told something else (`toldOtherwise`) start afresh, quietly, from what the nodes before
 * them said last (`startAfresh`). A timer among them that was on stays on, and waits its whole time from the change
 * unless it is told true: what it lit always goes off. One that was off stays off, unless a node it did not hear
 * before says true. What a delay, debounce or throttle among them waited with is sent on when it is due, unless it
 * is told something else; a press or a time of day always is.
 *
 * An action set off and not begun is kept too, and done by the next engine. One that was begun is not done
 * again, whether it was carried through or not.
 *
 * Nothing here knows the VFS, the shell or the clock: the service gives them in `EngineOptions`.
 */

import { eventTypeMatches, pathIsUnder, textMatches, unmatchedField } from '@ein/api';
import type { AutomationNodeStatus, AutomationValue as Value } from '../api.ts';
import { type Automation, type Node, settingsOf, toldOtherwise, WAIT_SETTINGS } from './graph.ts';
import { evaluate, type Expression, NoValueYet } from './math.ts';
import { type Aggregate, aggregate, passes, printedOutputs, same, type Test, truthy, valueText } from './values.ts';
import { nameOfSender } from './graph.ts';
import { type Location, minuteOf, type TimeOfDay } from './sun.ts';

export type Message = {
  value: Value;
  /** Where it came from: `<device>/<endpoint>`, a file's folder, `clock`, `button`, a link's name, an event's type. */
  topic: string;
  /** When, in ms: a reading's own time, not when it was heard. */
  at: number;
  /** A press, which never goes back to false by itself. */
  event?: boolean;
  /** It goes back to a time of day, which like a press says that something happened, not how things are. */
  moment?: boolean;
  /** How many nodes it passed: a guard against links that go round. */
  hops: number;
};

/** What a device said, as the service hands it on. */
export type DeviceEvent = {
  device: string;
  /** Absent when the device came or went. */
  endpoint?: string;
  value?: Value;
  online?: boolean;
  event?: boolean;
  /** Ms. */
  at: number;
};

/** A file in a folder a file node watches: one that came (made there or moved in), was written, or is gone. */
export type FileEvent = {
  /** The folder, as its file nodes name it. */
  folder: string;
  path: string;
  change: 'came' | 'written' | 'gone';
  /** It came with nothing in it yet, and is sent once it is written. */
  empty?: boolean;
  /** Ms. */
  at: number;
};

/** An event of EiN, as the service hands it on: its type, the path of the node it is about, its data. */
export type FactEvent = {
  type: string;
  subject: string;
  data?: Record<string, unknown>;
  /** Ms. */
  at: number;
};

export type Action =
  | { kind: 'control'; endpoint: string; value: string }
  | { kind: 'shell'; line: string; env: Record<string, string>; timeoutMs: number }
  /** One of the automation's own scripts, by its name under `scripts/`. */
  | { kind: 'script'; script: string; env: Record<string, string>; timeoutMs: number }
  | { kind: 'event'; type: string; subject: string; data: Record<string, string> };

export type LogEntry = {
  node: string;
  kind: 'debug' | 'action' | 'error' | 'clock' | 'late';
  value?: Value;
  topic?: string;
  text?: string;
};

/** A node that sent, on which outputs; or one that held a value back, and why. */
type Trace = { node: string; value: Value; outputs?: string[]; skipped?: string };

/** Something said to an engine. While it is behind it is gathered, and kept over a restart, so it is plain data. */
type Heard =
  & { at: number; quiet?: boolean }
  & ({ device: DeviceEvent } | { fact: FactEvent } | { button: string } | { link: string; message: Message } | { file: string; path: string; folder: string });

/** A wait: of which node, when it is over, and what began it. Of those due at once the lowest `order` goes first. */
type Timer = { node: string; due: number; order: number; message: Message };

/** An action set off by `message` at `at`, that has yet to be done. Plain data. */
type Todo = { node: string; action: Action; message: Message; at: number };

/** What a node keeps, over a restart too. Plain data. */
type NodeState = {
  value?: Value;
  at?: number;
  messages: number;
  problem?: string;
  /** What a true-or-false node last sent, an aggregate's last result. */
  last?: Value;
  /** The latest value of each node wired in. */
  inputs: Record<string, Value>;
  /** What it last sent on each output, the latest last. */
  byOutput: Record<string, Message>;
  /** A clock's `every` slot, its `at`'s day. */
  slot?: number;
  day?: string;
  /** When a throttle last sent. */
  sent?: number;
};

/** The latest reading of each endpoint, `<device>/<endpoint>`. */
type Readings = Record<string, { value: Value; at: number }>;

/** What an engine leaves for the next one of its automation. Plain data. */
export type Kept = {
  /** The time it had come to, in ms. Not there in what `keptBefore` reads: then every node starts afresh. */
  at?: number;
  /** When the clock was last looked at, in ms. */
  ticked?: number;
  nodes: Record<string, Partial<NodeState>>;
  timers: Timer[];
  readings: Readings;
  /** When each endpoint that has presses was last pressed, in ms. */
  pressed: Record<string, number>;
  /** What was said since `at` that it had yet to live through. */
  heard: Heard[];
  /** The actions set off and not begun, the first first. */
  todo?: Todo[];
  /** After a change: the nodes that start afresh. */
  afresh?: string[];
};

/** What is so as an engine starts: the latest reading of each endpoint, and which devices are there. */
type Seeds = { values?: Map<string, { value: Value; at: number }>; online?: Map<string, boolean> };

export type LocalTime = {
  /** `2026-11-09`. */
  day: string;
  /** Minutes since midnight. */
  minute: number;
  /** Monday 0. */
  weekday: number;
};

type EngineOptions = {
  /** Call `fn` after `ms`, and answer how to call it off. */
  schedule(fn: () => void, ms: number): () => void;
  now(): number;
  localTime(ms: number): LocalTime;
  /** Do an action as the automation's owner; a shell's or script's answer is what it printed. */
  act(node: string, action: Action): Promise<Value | void>;
  /** Whether an action may begin now. One that may not is left for the next engine. */
  mayAct?(): boolean;
  /** A link out's message, for every link in of that name of the same owner's. `quiet` when it is too old for one that is not behind too. */
  link?(name: string, message: Message, quiet: boolean): void;
  log?(entry: LogEntry): void;
  /** Each send, and each value held back, while not quiet: for following a run step by step. */
  trace?(trace: Trace): void;
};

/** An action as the run log says it. */
const actionText = (action: Action): string =>
  action.kind === 'control'
    ? `${action.value} > ${action.endpoint}`
    : action.kind === 'event'
    ? `${action.type} about ${action.subject}`
    : action.kind === 'script'
    ? `scripts/${action.script}`
    : action.line;

/** The most nodes a message passes: past it, a message goes round, through links, and is dropped. */
const MAX_HOPS = 64;
const SHELL_TIMEOUT_MS = 30_000;
/** How long a file must go unwritten before a file node sends it: a file written in pieces is sent once, whole. */
const FILE_SETTLE_MS = 2000;
/** The most files a file node waits on to be written: past it, the longest waiting is forgotten. */
const MAX_WAITING_FILES = 1000;
/** The most that is gathered while an engine is behind: past it the oldest is dropped. */
const MAX_HEARD = 100_000;
const MINUTE = 60_000;
/** How far back the minutes of a stop are lived through one by one. */
const TICKS_BACK_MS = 2 * 24 * 60 * MINUTE;
/** The longest a timer of the platform waits: a longer wait is set again when that is over. */
const MAX_SCHEDULE_MS = 2 ** 31 - 1;

const hhmm = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

const inWindow = (local: LocalTime, from: number, to: number, days?: number[]): boolean => {
  if (days && !days.includes(local.weekday)) return false;
  return from <= to ? local.minute >= from && local.minute < to : local.minute >= from || local.minute < to;
};

/**
 * What an automation reads: the endpoints its device nodes listen to and its controls write, the
 * devices whose coming and going it follows, the folders its file nodes watch, the events it hears
 * (patterns) and those it raises.
 */
type Reads = { endpoints: string[]; controls: string[]; devices: string[]; folders: string[]; events: string[]; raises: string[]; scripts: string[] };

export const readsOf = (automation: Automation): Reads => {
  const of = (type: string, key: string) => [...new Set([...automation.nodes.values()].filter((node) => node.type === type).map((node) => node.config[key] as string))];
  return {
    endpoints: of('device', 'endpoint'),
    controls: of('control', 'endpoint'),
    devices: of('online', 'device'),
    folders: of('file', 'folder'),
    events: of('event-in', 'event'),
    raises: of('event-out', 'event'),
    scripts: of('script', 'script'),
  };
};

/** A value of an event's data as text, as `with` names it. */
const dataText = (value: unknown): string | undefined => value === undefined || value === null ? undefined : typeof value === 'object' ? JSON.stringify(value) : String(value);

/** The outputs `node` sends `value` on, unless it names one. */
const outputsOf = (node: Node, value: Value): string[] => node.kind.boolean ? ['out', truthy(value) ? 'true' : 'false'] : ['out'];

/** What `nodes` holds of the node `id`, which may be called what every object has. */
const stateIn = (nodes: Kept['nodes'], id: string): Partial<NodeState> | undefined => Object.hasOwn(nodes, id) ? nodes[id] : undefined;

/** The latest value a node has of the node `from` wired into it. */
const inputOf = ({ inputs }: NodeState, from: string): Value | undefined => Object.hasOwn(inputs, from) ? inputs[from] : undefined;

/** The nodes that answer from the latest value of each node wired in. */
const JOINS = ['and', 'or', 'math', 'aggregate'];

/** The nodes that pass on what they wait with. */
const PASS_ON = ['delay', 'debounce', 'throttle'];

/** The nodes `ids` of an automation, each after those of them that are wired into it. */
const inOrder = (automation: Automation, ids: Set<string>): Node[] => {
  const ordered = new Set<Node>();
  const add = (id: string) => {
    const node = automation.nodes.get(id);
    if (!node || !ids.has(id) || ordered.has(node)) return;
    for (const from of automation.senders.get(id) ?? []) add(from);
    ordered.add(node);
  };
  for (const id of ids) add(id);
  return [...ordered];
};

/**
 * What an automation changed from `was` to `next` takes over. A node that is told the same as before keeps its
 * state, its wait counted anew from when it began where only how long it waits was changed. Of the others,
 * which start afresh, a timer keeps whether it was on, a throttle when it last sent, and one that passes on what
 * it waited with that too. An action not begun is still done where its node does the same as before, and a control's
 * always: the lamp it was to switch off is no less on.
 */
export const handedOver = (kept: Kept, was: Automation, next: Automation): Kept => {
  const told = toldOtherwise(was, next);
  const old = (id: string) => was.nodes.get(id)?.type === next.nodes.get(id)!.type ? stateIn(kept.nodes, id) : undefined;
  // One that had yet to start afresh still has to.
  for (const id of kept.afresh ?? []) if (next.nodes.has(id)) told.add(id);
  const nodes = [...next.nodes.values()].flatMap((node): [string, Partial<NodeState>][] => {
    const state = old(node.id);
    if (!state) return [];
    if (!told.has(node.id)) return [[node.id, state]];
    return node.type === 'timer' ? [[node.id, { last: state.last, inputs: state.inputs }]] : node.type === 'throttle' ? [[node.id, { sent: state.sent }]] : [];
  });
  const timers = kept.timers.filter(({ node }) => next.nodes.has(node) && old(node) && (!told.has(node) || PASS_ON.includes(next.nodes.get(node)!.type))).map((timer) => {
    const setting = WAIT_SETTINGS[next.nodes.get(timer.node)!.type]!;
    const longer = (next.nodes.get(timer.node)!.config[setting] as number) - (was.nodes.get(timer.node)!.config[setting] as number);
    return { ...timer, due: timer.due + longer };
  });
  const todo = kept.todo?.filter(({ node }) => {
    const [before, after] = [was.nodes.get(node), next.nodes.get(node)];
    return before && after?.type === before.type && (after.type === 'control' || settingsOf(after) === settingsOf(before));
  });
  return { ...kept, nodes: Object.fromEntries(nodes), timers, ...(todo ? { todo } : {}), afresh: [...told] };
};

/** What the state files of 0.6.3-dev.33 and older held, of it what is read. Those of 0.6.1 and older were the deadlines alone. */
type KeptBefore = { deadlines?: DeadlineBefore[]; sent?: Record<string, Value>; throttled?: Record<string, number> };
type DeadlineBefore = { node: string; due: number; value?: Value; topic?: string; at?: number; event?: boolean; quietly?: boolean };

/**
 * What the state file of `automation` holds. 0.6.3-dev.33 and older kept only parts of the state: of theirs, which timers
 * were on, which held nodes had sent, and what a delay, debounce or throttle waited with. The rest starts afresh,
 * and the timers wait their whole time once more.
 */
export const keptBefore = (file: Kept | KeptBefore | DeadlineBefore[], automation: Automation): Kept => {
  if ('nodes' in file) return file;
  const { deadlines = [], sent = {}, throttled = {} } = Array.isArray(file) ? { deadlines: file } : file;
  const typeOf = (id: string) => automation.nodes.get(id)?.type ?? '';
  const nodes: [string, Partial<NodeState>][] = [
    ...deadlines.filter(({ node }) => typeOf(node) === 'timer').map(({ node }): [string, Partial<NodeState>] => [node, { last: true }]),
    ...Object.entries(sent).map(([node, last]): [string, Partial<NodeState>] => [node, { last }]),
    ...Object.entries(throttled).map(([node, at]): [string, Partial<NodeState>] => [node, { sent: at }]),
  ];
  const timers = deadlines.flatMap(({ node, due, value, topic = node, at = due, event, quietly }, order): Timer[] =>
    PASS_ON.includes(typeOf(node)) && value !== undefined && !quietly ? [{ node, due, order, message: { value, topic, at, ...(event ? { event } : {}), hops: 0 } }] : []
  );
  return { nodes: Object.fromEntries(nodes), timers, readings: {}, pressed: {}, heard: [] };
};

/** Text with `${value}` and `${topic}` filled in from a message. */
const filled = (template: string, value: Value, topic: string): string => template.replaceAll('${value}', valueText(value) ?? '').replaceAll('${topic}', topic);

/**
 * Whether a file's name matches a file node's Names, upper and lower case alike. A bracket in the
 * pattern also stands for itself, so `Invoice [2024]*.pdf` takes `invoice [2024] a.pdf`.
 */
const nameMatches = (pattern: string, name: string): boolean => [pattern, pattern.replaceAll('[', '[[]')].some((each) => textMatches(each, name, { ignoreCase: true }));

export class AutomationEngine {
  private readonly states = new Map<string, NodeState>();
  /** What it waits for, and how to call off the platform's timer for it: none while the engine is behind. */
  private readonly timers = new Map<Timer, (() => void) | undefined>();
  private timersSet = 0;
  private readings: Readings = {};
  private pressed: Record<string, number> = {};
  /** The latest readings when it started, which may be newer than those it hears of. */
  private seeds: Seeds = {};
  /** Told as an old message: no action runs. */
  private hush = false;
  /** While nodes start afresh: what one sends is only noted, for those after it to start from. */
  private starting = false;
  /** Whether it lives on `time`, and gathers what it is told, until it has caught up. */
  private behind = false;
  private time = 0;
  /** When it was primed, in ms: what was due `maxLateMs` before that is too late to act on. */
  private startedAt = 0;
  private maxLateMs = Infinity;
  /** What it has yet to live through, and from where in it. */
  private heard: Heard[] = [];
  private heardUntil = 0;
  /** Whether it lives through that now, in the order it was said. */
  private catchingUp = false;
  private stopped = false;
  private actions: Promise<void> = Promise.resolve();
  /** The actions set off and not begun, the first first. */
  private todo: Todo[] = [];
  /** What each control was last set to, or is about to be, until it says so itself. */
  private readonly ordered = new Map<string, string>();
  /** The readings that nobody told it of, by endpoint, as the message that says so may yet come. */
  private readonly foundOut = new Map<string, { value: Value; at: number }>();
  private lastTick?: number;
  /** The files a file node will send once nothing more is written to them, by `<node>\n<path>`: how to call each off. */
  private readonly settling = new Map<string, () => void>();
  /** The files that came empty, by `<node>\n<path>`, sent once they are written. */
  private readonly waiting = new Set<string>();

  private readonly hasClock: boolean;

  constructor(readonly name: string, readonly automation: Automation, private readonly options: EngineOptions) {
    this.hasClock = [...automation.nodes.values()].some(({ type }) => type === 'clock' || type === 'between');
    for (const id of automation.nodes.keys()) this.states.set(id, { messages: 0, inputs: {}, byOutput: {} });
  }

  /** What it reads and writes. */
  reads(): Reads {
    return readsOf(this.automation);
  }

  /**
   * Start from what the engine before it kept, or from the latest readings when there is none. Given
   * `options`, it gathers what it is told from then on until `caughtUp`.
   */
  prime(seeds: Seeds, options?: { kept?: Kept; maxLateMs?: number }): void {
    const { kept, maxLateMs = Infinity } = options ?? {};
    this.startedAt = this.options.now();
    this.maxLateMs = maxLateMs;
    this.behind = true;
    // The clock may have been set back since.
    this.time = Math.min(kept?.at ?? this.startedAt, this.startedAt);
    this.seeds = seeds;
    this.readings = { ...kept?.readings };
    this.pressed = { ...kept?.pressed };
    // Of an endpoint that is new to it, what was so by then.
    for (const [key, seed] of seeds.values ?? []) if (!Object.hasOwn(this.readings, key) && seed.at <= this.time) this.readings[key] = seed;
    this.heard = [...kept?.heard ?? []];
    const afresh = new Set(kept?.at === undefined ? this.automation.nodes.keys() : kept.afresh ?? []);
    for (const [id, state] of this.states) if (!afresh.has(id)) Object.assign(state, structuredClone(stateIn(kept!.nodes, id)));
    // Without the time they were kept at, those that are too late are not lived through as such.
    const timers = (kept?.timers ?? []).filter(({ due }) => kept!.at !== undefined || this.startedAt - due <= maxLateMs);
    for (const timer of timers) if (!afresh.has(timer.node)) this.timers.set(timer, undefined);
    this.timersSet = Math.max(0, ...timers.map(({ order }) => order + 1));
    this.todo = (kept?.todo ?? []).filter(({ at }) => this.startedAt - at <= maxLateMs);
    for (const { action } of this.todo) if (action.kind === 'control') this.ordered.set(action.endpoint, action.value);
    this.lastTick = Math.min(kept?.ticked ?? this.time, this.time);
    this.startAfresh(afresh, { nodes: kept?.nodes ?? {}, timers });
    if (!options) this.caughtUp();
  }

  /**
   * The nodes `ids` start from what those before them said last, each after those it hears: quietly,
   * and a press or a time of day begins nothing. `kept` has what they had before.
   */
  private startAfresh(ids: Set<string>, { nodes, timers }: Pick<Kept, 'nodes' | 'timers'> = { nodes: {}, timers: [] }): void {
    this.starting = true;
    this.inHush(() => {
      for (const node of inOrder(this.automation, ids)) {
        const state = this.state(node.id);
        const before = stateIn(nodes, node.id) ?? {};
        if (node.type === 'device') {
          const [device, endpoint] = (node.config.endpoint as string).split('/');
          const reading = this.readings[node.config.endpoint as string];
          if (reading) this.sendReading(node, { device, endpoint, ...reading });
        } else if (node.type === 'online') {
          const online = this.seeds.online?.get(node.config.device as string);
          if (online !== undefined) this.sendChange(node, { value: online, topic: node.config.device as string, at: this.time, hops: 0 }, online);
        } else if (node.type === 'clock' || node.type === 'between') this.tickNode(node, this.time);
        else {
          const told = this.toldBy(node);
          for (const { from, message } of told) state.inputs[from] = message.value;
          const last = told.at(-1)?.message;
          if (node.type === 'throttle') state.sent = before.sent;
          // One that was off is on only for a true it has not heard before.
          const news = told.filter(({ from }) => ids.has(from) || !Object.hasOwn(before.inputs ?? {}, from));
          if (node.type === 'timer' && typeof before.last === 'boolean' && (before.last || !truthy(news.at(-1)?.message.value))) {
            this.sendChange(node, { topic: node.id, hops: 0, ...last, value: before.last, at: this.time }, before.last);
            if (before.last && !truthy(last?.value)) this.wait(node, { topic: node.id, hops: 0, ...last, value: false, at: this.time });
            continue;
          }
          if (node.type === 'held' && before.last === true && truthy(last?.value)) {
            this.sendChange(node, last!, true);
            continue;
          }
          for (const { message } of JOINS.includes(node.type) ? told.slice(-1) : told) {
            // What a throttle was told before it last sent, it has sent, or left out.
            if (node.type === 'throttle' && message.at <= (state.sent ?? -Infinity)) this.send(node, message, message.value);
            else this.take(node, state, message);
          }
          const waited = timers.filter((timer) => timer.node === node.id).sort((a, b) => a.order - b.order);
          const says = told.at(-1)?.message.value;
          const waits = this.timersOf(node.id).length > 0;
          const agrees = says === undefined || same(says, waited.at(-1)?.message.value);
          for (const timer of waited) {
            const happened = timer.message.event || timer.message.moment;
            if (waits ? happened && node.type === 'delay' : happened || agrees) this.timers.set(timer, undefined);
          }
        }
      }
    });
    this.starting = false;
  }

  /** What the nodes wired into `node` said last, the latest last, but for what only says that something happened. */
  private toldBy(node: Node): { from: string; message: Message }[] {
    return (this.automation.senders.get(node.id) ?? []).flatMap((from) => {
      const { wires } = this.automation.nodes.get(from)!;
      return Object.entries(this.state(from).byOutput)
        .filter(([output, { event, moment }]) => wires[output]?.includes(node.id) && !event && !moment)
        .map(([, message]) => ({ from, message }));
    }).sort((a, b) => a.message.at - b.message.at);
  }

  /** All that was said while nothing ran has been told: live through it, and go on from now. */
  caughtUp(): void {
    AutomationEngine.catchUp([this]);
  }

  /**
   * Bring engines that are behind to now together, whatever comes first of them all in its turn: one may
   * tell another something over a link, or switch the same lamp.
   */
  static catchUp(engines: AutomationEngine[]): void {
    const behind = engines.filter((engine) => engine.behind && !engine.stopped);
    for (const engine of behind) engine.gather();
    for (;;) {
      let first: { engine: AutomationEngine; at: number; step: () => void } | undefined;
      for (const engine of behind) {
        const next = engine.next();
        if (next && next.at < (first?.at ?? Infinity)) first = { engine, ...next };
      }
      if (!first) break;
      first.engine.time = first.at;
      first.step();
    }
    for (const engine of behind) engine.goLive();
  }

  /** Put what it was told in order, with what nobody told it: a reading or a coming or going that was lost as EiN was killed. */
  private gather(): void {
    const last = new Map<string, { value?: Value; at: number }>();
    for (const item of this.heard) {
      if (!('device' in item) || item.device.event) continue;
      const { device: { device, endpoint, value, online, at } } = item;
      const key = endpoint === undefined ? device : `${device}/${endpoint}`;
      if (at >= (last.get(key)?.at ?? -Infinity)) last.set(key, { value: endpoint === undefined ? online : value, at });
    }
    for (const [key, { value, at }] of this.seeds.values ?? []) {
      const known = last.get(key) ?? this.readings[key];
      if (known && at <= known.at) continue;
      const [device, endpoint] = key.split('/');
      this.heard.push({ at, device: { device, endpoint, value, at } });
      this.foundOut.set(key, { value, at });
    }
    for (const node of this.automation.nodes.values()) {
      if (node.type !== 'online') continue;
      const device = node.config.device as string;
      const online = this.seeds.online?.get(device);
      if (online === undefined || online === (last.get(device)?.value ?? this.state(node.id).last)) continue;
      this.heard.push({ at: this.startedAt, device: { device, online, at: this.startedAt } });
      last.set(device, { value: online, at: this.startedAt });
    }
    this.seeds = {};
    this.catchingUp = true;
    this.heard.sort((a, b) => a.at - b.at);
    if (this.lastTick! < this.startedAt - TICKS_BACK_MS) this.lastTick = this.startedAt - TICKS_BACK_MS;
  }

  /** What comes next while it is behind, by now: a wait that is over, before something said at that moment, before the minute. */
  private next(): { at: number; step: () => void } | undefined {
    const timer = this.firstTimer();
    const heard = this.heard[this.heardUntil];
    const minute = this.hasClock ? (Math.floor(this.lastTick! / MINUTE) + 1) * MINUTE : Infinity;
    const [first] = [
      { at: timer?.due ?? Infinity, step: () => this.expire(timer!) },
      { at: heard?.at ?? Infinity, step: () => this.tellOnce(this.heard[this.heardUntil++]) },
      { at: minute, step: () => this.tickAll(minute) },
    ].map(({ at, step }) => ({ at: Math.max(at, this.time), step })).sort((a, b) => a.at - b.at);
    return first.at <= this.options.now() ? first : undefined;
  }

  private goLive(): void {
    this.behind = false;
    this.catchingUp = false;
    // Said by a clock that is ahead of this one.
    const ahead = this.heard.slice(this.heardUntil);
    this.heard = [];
    this.heardUntil = 0;
    for (const timer of this.timers.keys()) this.arm(timer);
    for (const _ of this.todo) this.doNext();
    for (const item of ahead) this.tellOnce(item);
  }

  /** What it was told while behind, but for what it had heard already: a message is handed on again when EiN was killed before it was acknowledged. */
  private tellOnce(item: Heard): void {
    if ('device' in item && item.device.endpoint !== undefined) {
      const { device, endpoint, value, event, at } = item.device;
      const key = `${device}/${endpoint}`;
      const known = this.readings[key];
      if (event ? at <= (this.pressed[key] ?? -Infinity) : known && (at < known.at || (at === known.at && same(value ?? null, known.value)))) return;
    }
    // Said before the time it had come to: as old as it is, though it is heard now.
    if (item.at < this.time && this.startedAt - item.at > this.maxLateMs) this.inHush(() => this.tell(item));
    else this.tell(item);
  }

  /** Something said: gathered while it is behind, or heard once the waits that were over by then are. */
  private hear(item: Heard): void {
    if (this.stopped) return;
    if (!this.behind) {
      if (this.knows(item)) return;
      this.runOut(Math.min(item.at, this.options.now()));
      return this.tell(item);
    }
    // While it catches up, what a link brings comes after what was said by then.
    const place = this.catchingUp ? this.heard.findLastIndex(({ at }) => at <= item.at) + 1 : this.heard.length;
    this.heard.splice(Math.max(place, this.heardUntil), 0, item);
    if (!this.catchingUp && this.heard.length > MAX_HEARD) this.heard.shift();
  }

  /** Whether it is the message of a reading it found out by itself as it started. */
  private knows(item: Heard): boolean {
    if (!('device' in item) || item.device.event) return false;
    const { device, endpoint, value, at } = item.device;
    const key = `${device}/${endpoint}`;
    const found = this.foundOut.get(key);
    if (!found || at < found.at) return false;
    this.foundOut.delete(key);
    return at === found.at && same(value ?? null, found.value);
  }

  private tell(item: Heard): void {
    if (item.quiet && !this.hush) return this.inHush(() => this.tell(item));
    if ('device' in item) return this.tellDevice(item.device, item.quiet);
    if ('fact' in item) return this.tellFact(item.fact);
    for (const node of this.automation.nodes.values()) {
      const said = { at: item.at, event: true, hops: 0 };
      if ('button' in item && node.id === item.button && node.type === 'button') {
        const value = (node.config.value as Value | undefined) ?? true;
        this.send(node, { ...said, value, topic: 'button' }, value);
      } else if ('file' in item && node.id === item.file && node.type === 'file') {
        this.send(node, { ...said, value: item.path, topic: item.folder }, item.path);
      } else if ('link' in item && node.type === 'link-in' && node.config.name === item.link) this.send(node, item.message, item.message.value);
    }
  }

  /** A device's reading, press, or coming and going. */
  handle(event: DeviceEvent, options: { quiet?: boolean } = {}): void {
    this.hear({ at: event.at, device: event, ...(options.quiet ? { quiet: true } : {}) });
  }

  /**
   * An event of EiN, to each event in whose pattern names its type, about a node under its folder,
   * with the data it asks for. Whether the owner may read the node is the service's to judge first.
   */
  handleEvent(event: FactEvent, options: { quiet?: boolean } = {}): void {
    this.hear({ at: event.at, fact: event, ...(options.quiet ? { quiet: true } : {}) });
  }

  private tellFact(event: FactEvent): void {
    for (const node of this.automation.nodes.values()) {
      if (node.type !== 'event-in' || !eventTypeMatches(node.config.event as string, event.type)) continue;
      const under = node.config.under as string | undefined;
      if (under && !pathIsUnder(under, event.subject)) continue;
      const wanted = (node.config.with as Record<string, string> | undefined) ?? {};
      const unmatched = unmatchedField(wanted, (key) => dataText(event.data?.[key]));
      if (unmatched !== undefined) {
        if (!this.quiet) this.options.trace?.({ node: node.id, value: event.subject, skipped: `its ${unmatched} is not ${wanted[unmatched]}` });
        continue;
      }
      this.send(node, { value: event.subject, topic: event.type, at: event.at, event: true, hops: 0 }, event.subject);
    }
  }

  /** What the clock says at `now`: called every few seconds. */
  tick(now: number): void {
    if (this.stopped || this.behind) return;
    this.runOut(now);
    this.tickAll(now);
  }

  private tickAll(now: number): void {
    const before = this.lastTick;
    this.lastTick = now;
    for (const type of ['clock', 'between']) {
      for (const node of this.automation.nodes.values()) if (node.type === type) this.tickNode(node, now, before);
    }
  }

  /** What a clock or between says at `now`, `before` being when the clock was last looked at. */
  private tickNode(node: Node, now: number, before?: number): void {
    const local = this.options.localTime(now);
    const state = this.state(node.id);
    if (node.type === 'between') {
      const from = this.timeToday(node, 'from', now, local).minute;
      const until = this.timeToday(node, 'until', now, local).minute;
      const inside = inWindow(local, from, until, node.config.days as number[] | undefined);
      return this.sendChange(node, { value: inside, topic: 'clock', at: now, hops: 0 }, inside);
    }
    const every = node.config.every as number | undefined;
    if (every !== undefined) {
      const slot = Math.floor(now / every);
      const was = state.slot;
      state.slot = slot;
      if (was === undefined || slot === was) return;
    } else {
      if (before === undefined) return;
      const earlier = this.options.localTime(before);
      const { minute: at, comes } = this.timeToday(node, 'at', now, local);
      const days = node.config.days as number[] | undefined;
      if (!comes || state.day === local.day || local.minute < at) return;
      // Passed since the last tick: earlier today before it, or yesterday.
      if (earlier.day === local.day && earlier.minute >= at) return;
      state.day = local.day;
      if (days && !days.includes(local.weekday)) return;
    }
    if (!this.quiet) this.options.log?.({ node: node.id, kind: 'clock', value: hhmm(local.minute) });
    this.send(node, { value: hhmm(local.minute), topic: 'clock', at: now, moment: true, hops: 0 }, hhmm(local.minute));
  }

  /**
   * A file in a folder: each file node watching it sends its path once nothing more has been
   * written to it for `FILE_SETTLE_MS`. A file that came empty waits until it is written; one that
   * is gone before then is not sent.
   */
  file(event: FileEvent): void {
    if (this.stopped) return;
    const name = event.path.slice(event.path.lastIndexOf('/') + 1);
    for (const node of this.automation.nodes.values()) {
      if (node.type !== 'file' || node.config.folder !== event.folder) continue;
      const key = `${node.id}\n${event.path}`;
      const known = this.settling.has(key) || this.waiting.has(key);
      this.settling.get(key)?.();
      this.settling.delete(key);
      this.waiting.delete(key);
      if (event.change === 'gone') continue;
      const match = node.config.match as string | undefined;
      if (match !== undefined && !nameMatches(match, name)) {
        this.options.trace?.({ node: node.id, value: event.path, skipped: `only names that match ${match} are passed on` });
        continue;
      }
      if (event.change === 'written' && !known && !node.config.changes) continue;
      if (event.change === 'came' && event.empty) {
        this.waiting.add(key);
        if (this.waiting.size > MAX_WAITING_FILES) this.waiting.delete(this.waiting.values().next().value!);
        continue;
      }
      this.settling.set(
        key,
        this.options.schedule(() => {
          this.settling.delete(key);
          this.hear({ at: this.options.now(), file: node.id, path: event.path, folder: event.folder });
        }, FILE_SETTLE_MS),
      );
    }
  }

  /** A button node pressed. */
  press(id: string): void {
    if (this.automation.nodes.get(id)?.type !== 'button') throw new Error(`${this.name} has no button ${id}`);
    this.hear({ at: this.options.now(), button: id });
  }

  /** A link out's message, sent from one of the same owner's automations. One that is `quiet` is for an engine that is behind too. */
  link(name: string, message: Message, quiet = false): void {
    if (message.hops > MAX_HOPS || (quiet && !this.behind)) return;
    this.hear({ at: message.at, link: name, message });
  }

  /** What each node last did. */
  status(): Record<string, AutomationNodeStatus> {
    const iso = (ms?: number) => ms === undefined ? undefined : new Date(ms).toISOString();
    return Object.fromEntries([...this.states].map(([id, state]) => {
      const dues = this.timersOf(id).map(({ due }) => due);
      const outputs = Object.entries(state.byOutput);
      return [id, {
        ...(state.value !== undefined ? { value: state.value } : {}),
        ...(state.at !== undefined ? { at: iso(state.at) } : {}),
        ...(outputs.length ? { outputs: Object.fromEntries(outputs.map(([output, sent]) => [output, { value: sent.value, at: iso(sent.at)! }])) } : {}),
        ...(dues.length ? { due: iso(Math.min(...dues)) } : {}),
        ...(state.problem ? { problem: state.problem } : {}),
        messages: state.messages,
      }];
    }));
  }

  /** Once the actions begun so far are done, and what they set going has been sent on. */
  settled(): Promise<void> {
    return this.actions;
  }

  /** Everything the next engine of the automation goes on from. */
  keeps(): Kept {
    return structuredClone({
      at: this.now(),
      ...(this.lastTick === undefined ? {} : { ticked: this.lastTick }),
      nodes: Object.fromEntries(this.states),
      timers: [...this.timers.keys()],
      readings: this.readings,
      pressed: this.pressed,
      heard: this.heard,
      todo: this.todo,
    });
  }

  /** What the engine of the automation once changed to `next` goes on from (`handedOver`). */
  handOver(next: Automation): Kept {
    return handedOver(this.keeps(), this.automation, next);
  }

  /** Stop: no timer fires and no action starts after this. What it `keeps` stays what it was. */
  stop(): void {
    this.stopped = true;
    for (const cancel of this.settling.values()) cancel();
    this.settling.clear();
    this.waiting.clear();
    for (const cancel of this.timers.values()) cancel?.();
  }

  /** Settles once the actions begun so far are done. */
  async idle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.actions;
      await seen;
    } while (seen !== this.actions);
  }

  /** The time it lives at, in ms. */
  private now(): number {
    return this.behind ? this.time : this.options.now();
  }

  /** Whether what is told now moves state alone: it is an old message, or of longer ago than may still be acted on. */
  private get quiet(): boolean {
    return this.hush || (this.behind && this.startedAt - this.time > this.maxLateMs);
  }

  private inHush(fn: () => void): void {
    const was = this.hush;
    this.hush = true;
    try {
      fn();
    } finally {
      this.hush = was;
    }
  }

  private state(id: string): NodeState {
    return this.states.get(id)!;
  }

  private tellDevice(event: DeviceEvent, retained = false): void {
    if (event.endpoint === undefined) {
      const { online } = event;
      if (typeof online !== 'boolean') return;
      for (const node of this.automation.nodes.values()) {
        if (node.type === 'online' && node.config.device === event.device) this.sendChange(node, { value: online, topic: event.device, at: event.at, hops: 0 }, online);
      }
      return;
    }
    if (event.value === undefined) return;
    const key = `${event.device}/${event.endpoint}`;
    if (event.event) this.pressed[key] = event.at;
    else {
      const known = this.readings[key];
      // Said again, or older than what was said since.
      if (retained && known && (event.at <= known.at || same(event.value, known.value))) return;
      this.readings[key] = { value: event.value, at: event.at };
      const yetToSet = this.todo.some(({ action }) => action.kind === 'control' && action.endpoint === key);
      if (!yetToSet || same(event.value, this.ordered.get(key))) this.ordered.delete(key);
    }
    for (const node of this.automation.nodes.values()) if (node.type === 'device' && node.config.endpoint === key) this.sendReading(node, event);
  }

  private sendReading(node: Node, { value, at, event }: DeviceEvent): void {
    const only = node.config.is as Value | undefined;
    if (only !== undefined && !same(value!, only)) {
      if (!this.quiet) this.options.trace?.({ node: node.id, value: value!, skipped: `only ${JSON.stringify(only)} is passed on` });
      return;
    }
    this.send(node, { value: value!, topic: node.config.endpoint as string, at, ...(event ? { event: true } : {}), hops: 0 }, value!);
  }

  /** The minute of today a node's time setting falls on, a sun time's at the node's location. */
  private timeToday(node: Node, key: string, now: number, local: LocalTime): { minute: number; comes: boolean } {
    return minuteOf(node.config[key] as TimeOfDay, node.config.location as Location | undefined, now, local, this.options.localTime);
  }

  /** Send `value` on from `node`: on `out`, and on `true` or `false` for a node that says which. */
  private send(node: Node, message: Message, value: Value, output?: string): void {
    const state = this.state(node.id);
    state.value = value;
    state.at = message.at;
    const next: Message = { ...message, value, hops: message.hops + 1 };
    if (next.hops > MAX_HOPS) {
      state.problem = 'a message went round too many nodes and was dropped';
      return;
    }
    const outputs = output !== undefined ? [output] : outputsOf(node, value);
    if (!this.quiet) this.options.trace?.({ node: node.id, value, outputs });
    for (const each of outputs) {
      delete state.byOutput[each];
      state.byOutput[each] = next;
      if (this.starting) continue;
      for (const target of node.wires[each] ?? []) this.deliver(target, node.id, next);
    }
  }

  /** Send a true or false only when it changed, unless the node's `every` is set. */
  private sendChange(node: Node, message: Message, value: boolean): void {
    const state = this.state(node.id);
    if (state.last === value && !node.config.every) {
      if (!this.quiet) this.options.trace?.({ node: node.id, value, skipped: 'the same as it last sent' });
      return;
    }
    state.last = value;
    this.send(node, message, value);
  }

  private timersOf(id: string): Timer[] {
    return [...this.timers.keys()].filter(({ node }) => node === id);
  }

  /** The wait that is over first. */
  private firstTimer(): Timer | undefined {
    let first: Timer | undefined;
    for (const timer of this.timers.keys()) if (!first || timer.due < first.due || (timer.due === first.due && timer.order < first.order)) first = timer;
    return first;
  }

  /**
   * Have `node` wait with `message` until `due`, by default for its time from when that was said. What a quiet message
   * would have had it do by now it has done, quietly, as of then.
   */
  private wait(node: Node, message: Message, due = message.at + (node.config[WAIT_SETTINGS[node.type]!] as number)): void {
    if (this.hush && due <= this.now()) return this.waited(node, message, due);
    const timer: Timer = { node: node.id, due, order: this.timersSet++, message };
    this.timers.set(timer, undefined);
    if (!this.behind) this.arm(timer);
  }

  private arm(timer: Timer): void {
    const ms = Math.max(0, timer.due - this.options.now());
    this.timers.set(
      timer,
      this.options.schedule(() => {
        if (this.stopped || !this.timers.has(timer)) return;
        if (ms > MAX_SCHEDULE_MS) this.arm(timer);
        else this.runOut(timer.due);
      }, Math.min(ms, MAX_SCHEDULE_MS)),
    );
  }

  private callOff(timer: Timer): void {
    this.timers.get(timer)?.();
    this.timers.delete(timer);
  }

  private cancelTimers(node: Node): void {
    for (const timer of this.timersOf(node.id)) this.callOff(timer);
  }

  /** Carry out the waits that are over by `at`, the first first. */
  private runOut(at: number): void {
    for (let timer = this.firstTimer(); timer && timer.due <= at; timer = this.firstTimer()) this.expire(timer);
  }

  private expire(timer: Timer): void {
    this.callOff(timer);
    if (this.behind && !this.quiet && timer.due < this.startedAt) {
      this.options.log?.({ node: timer.node, kind: 'late', text: `due ${new Date(timer.due).toISOString()}` });
    }
    this.waited(this.automation.nodes.get(timer.node)!, timer.message, this.now());
  }

  /** What a node does once it has waited with `message`, as of `at`. */
  private waited(node: Node, message: Message, at: number): void {
    if (node.type === 'timer' || node.type === 'held') return this.sendChange(node, { ...message, at }, node.type === 'held');
    if (node.type === 'throttle') this.state(node.id).sent = at;
    this.send(node, { ...message, at }, message.value);
  }

  private deliver(id: string, from: string, message: Message): void {
    const node = this.automation.nodes.get(id);
    if (!node) return;
    const state = this.state(id);
    state.messages++;
    state.inputs[from] = message.value;
    this.take(node, state, message);
  }

  /** `receive`, with what goes wrong kept on the node. */
  private take(node: Node, state: NodeState, message: Message): void {
    try {
      this.receive(node, state, message);
    } catch (error) {
      state.problem = error instanceof Error ? error.message : String(error);
      if (!this.quiet) this.options.log?.({ node: node.id, kind: 'error', text: state.problem });
    }
  }

  private wiredIn(node: Node, state: NodeState): Value[] {
    return (this.automation.senders.get(node.id) ?? []).filter((id) => Object.hasOwn(state.inputs, id)).map((id) => state.inputs[id]);
  }

  private receive(node: Node, state: NodeState, message: Message): void {
    const { config } = node;
    const value = message.value;
    switch (node.type) {
      case 'compare':
        return this.sendChange(node, message, passes(config as Test, value));
      case 'and':
      case 'or': {
        const senders = this.automation.senders.get(node.id) ?? [];
        const values = senders.map((id) => truthy(inputOf(state, id)));
        return this.sendChange(node, message, node.type === 'and' ? values.every(Boolean) : values.some(Boolean));
      }
      case 'not':
        return this.sendChange(node, message, !truthy(value));
      case 'switch': {
        const cases = config.cases as { name: string; test: Test }[];
        const hit = cases.find((each) => passes(each.test, value));
        return this.send(node, message, value, hit?.name ?? 'else');
      }
      case 'math': {
        const names: Record<string, Value | undefined> = { value, topic: message.topic };
        for (const id of this.automation.senders.get(node.id) ?? []) names[nameOfSender(id)] = inputOf(state, id);
        try {
          const result = evaluate(config.expression as Expression, names);
          state.problem = undefined;
          return this.send(node, message, result);
        } catch (error) {
          if (error instanceof NoValueYet) {
            state.problem = `waits for ${error.missing}`;
            return;
          }
          throw error;
        }
      }
      case 'aggregate': {
        const result = aggregate(config.fn as Aggregate, this.wiredIn(node, state));
        if (result === undefined || (!config.every && state.last !== undefined && same(result, state.last))) return;
        state.last = result;
        return this.send(node, message, result);
      }
      case 'set': {
        const wanted = config.value as Value;
        const result = typeof wanted === 'string' && wanted.includes('${') ? filled(wanted, value, message.topic) : wanted;
        return this.send(node, message, result);
      }
      case 'delay':
        return this.wait(node, message);
      case 'debounce':
        this.cancelTimers(node);
        return this.wait(node, message);
      case 'throttle': {
        const now = this.now();
        // Its time counts from when a quiet message came, too.
        const at = this.hush ? Math.min(message.at, now) : now;
        const due = state.sent === undefined ? at : state.sent + (config.for as number);
        // An older value that has yet to be sent gives way.
        this.cancelTimers(node);
        if (at < due) return this.wait(node, message, due);
        state.sent = at;
        return this.send(node, message, value);
      }
      case 'timer':
        this.cancelTimers(node);
        if (truthy(value)) this.sendChange(node, message, true);
        if (!truthy(value) || message.event) this.wait(node, message);
        return;
      case 'held':
        if (!truthy(value)) {
          this.cancelTimers(node);
          return this.sendChange(node, message, false);
        }
        if (state.last !== true && !this.timersOf(node.id).length) this.wait(node, message);
        return;
      case 'control':
        return this.control(node, state, message);
      case 'shell':
      case 'script': {
        if (this.quiet) return;
        const env: Record<string, string> = { VALUE: valueText(value) ?? '', TOPIC: message.topic };
        for (const id of this.automation.senders.get(node.id) ?? []) {
          if (Object.hasOwn(state.inputs, id)) env[nameOfSender(id)] = valueText(state.inputs[id]) ?? '';
        }
        const timeoutMs = (config.timeout as number | undefined) ?? SHELL_TIMEOUT_MS;
        const action: Action = node.type === 'script'
          ? { kind: 'script', script: config.script as string, env, timeoutMs }
          : { kind: 'shell', line: config.run as string, env, timeoutMs };
        return this.enqueue(node, action, message);
      }
      case 'event-out': {
        if (this.quiet) return;
        const about = config.subject === undefined ? value : typeof config.subject === 'string' ? filled(config.subject, value, message.topic) : config.subject as Value;
        const subject = valueText(about);
        if (!subject?.startsWith('/')) throw new Error(`it would be about ${JSON.stringify(about)}, which is no path: an event is about a node, such as /home/anna/Photos`);
        const data = { value: valueText(value) ?? '', topic: message.topic, automation: this.name };
        return this.enqueue(node, { kind: 'event', type: config.event as string, subject, data }, message);
      }
      case 'link-out':
        // An old message is for no one; what is too old to act on while this catches up is for those that do so too.
        if (!this.hush) this.options.link?.(config.name as string, message, this.quiet);
        return;
      case 'debug':
        if (!this.quiet) this.options.log?.({ node: node.id, kind: 'debug', value, topic: message.topic });
        state.value = value;
        state.at = message.at;
        return;
    }
  }

  /**
   * Write a control: the node's value, else the one that came. A value the control already has, with no
   * other on its way to it, is not written again (a toggle always is); the message goes on either way.
   */
  private control(node: Node, state: NodeState, message: Message): void {
    const endpoint = node.config.endpoint as string;
    const wanted = (node.config.value as Value | undefined) ?? message.value;
    const text = valueText(wanted);
    if (text === undefined) return;
    const current = this.readings[endpoint];
    const ordered = this.ordered.get(endpoint);
    if (text !== 'toggle' && current && same(current.value, text) && (ordered === undefined || same(ordered, text))) {
      state.problem = undefined;
      return this.send(node, message, wanted);
    }
    if (this.quiet) return;
    this.ordered.set(endpoint, text);
    this.enqueue(node, { kind: 'control', endpoint, value: text }, message);
  }

  /** Do an action after those set off before it. */
  private enqueue(node: Node, action: Action, message: Message): void {
    this.todo.push({ node: node.id, action, message, at: this.now() });
    if (!this.behind) this.doNext();
  }

  /** Do the first of the actions that have yet to be, once those before it are done, and go on with what it answered. */
  private doNext(): void {
    this.actions = this.actions.then(async () => {
      if (this.stopped || this.options.mayAct?.() === false) return;
      const next = this.todo.shift();
      if (!next) return;
      const { node: id, action, message } = next;
      const node = this.automation.nodes.get(id)!;
      const state = this.state(id);
      try {
        const result = await this.options.act(id, action);
        state.problem = undefined;
        this.options.log?.({ node: id, kind: 'action', text: actionText(action) });
        if (!this.stopped) this.done(node, action, { ...message, at: this.options.now() }, result);
      } catch (error) {
        if (action.kind === 'control' && !this.todo.some((each) => each.action.kind === 'control' && each.action.endpoint === action.endpoint)) {
          this.ordered.delete(action.endpoint);
        }
        state.problem = error instanceof Error ? error.message : String(error);
        this.options.log?.({ node: id, kind: 'error', text: state.problem });
      }
    });
  }

  /** Send on what an action that is done answered. */
  private done(node: Node, action: Action, message: Message, result: Value | void): void {
    if (action.kind === 'control') return this.send(node, message, (node.config.value as Value | undefined) ?? message.value);
    if (action.kind === 'event') return this.send(node, message, action.subject);
    if (typeof result !== 'string') return this.send(node, message, result ?? null);
    const { sends, rest } = printedOutputs(result, (node.config.outputs as string[] | undefined) ?? []);
    for (const [output, each] of sends) this.send(node, message, each, output);
    this.send(node, message, rest);
  }
}

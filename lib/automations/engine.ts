/**
 * One automation running: messages flow from its inputs along its wires, each node doing what its
 * kind says, and its actions are handed to `act` one after another.
 *
 * A message is a value, where it came from (`topic`: an endpoint, a folder, `clock`, `button`, an
 * event's type) and when. Every node has one input; `and`, `or`, `math`, `aggregate`, `shell` and
 * `script` read the latest value of each node wired into them. A node that says true or false (compare, and, or, not, timer, held, between, online)
 * sends only when that changes, unless its `every` is set.
 *
 * Quiet: what the engine is primed with (each endpoint's latest reading, read when it starts) and a
 * message it is told is stale (a retained reading, one that waited in the queue) set every node's
 * state as if it had come, but run no action. Timers count from when a reading came, not from when
 * the engine heard it, so a light whose motion ended four minutes before a restart still goes off a
 * minute after it; a delay or debounce due before the engine heard it runs nothing. A timer or held node
 * whose wait ran out while nothing ran does act, when that is not too long ago (`prime`).
 *
 * After a restart the readings that came meanwhile are heard twice: the latest of each endpoint when
 * the engine is primed, and each in its turn from the queue. A node that sends only changes judges
 * those from the queue by what it had sent before the restart, not by what it was primed with.
 * What such a node says while priming begins a wait after it only when it is not what it had sent
 * before: a sensor that repeats its reading does not make a delay run again. What a node that
 * waits had sent on no reading tells, so that is kept, and is told to the nodes after it as a reading is.
 * A wait that priming begins gives way to the one the queue begins for the same news, and is not
 * carried out before the queue has handed on all that came meanwhile.
 *
 * Nothing here knows the VFS, the shell or the clock: the service gives them in `EngineOptions`.
 */

import type { AutomationNodeStatus, AutomationValue as Value } from '../api.ts';
import { type Automation, type Node, sendersOtherwise, toldOtherwise, WAIT_SETTINGS } from './graph.ts';
import { evaluate, type Expression, NoValueYet } from './math.ts';
import { type Aggregate, aggregate, nameMatches, passes, printedOutputs, same, type Test, truthy, valueText } from './values.ts';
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
  /** How many nodes it passed: a guard against links that go round. */
  hops: number;
  /** The node that sent it on. */
  from?: string;
  /** What the last node it passed that sends only changes said with it. */
  said?: Said;
  /** When the reading it goes back to was said, in ms, for one the engine is primed with or that may have come before it was. */
  read?: number;
  /** While priming: sent on before the restart already, and told for the nodes after it to know. */
  known?: boolean;
};

/** One thing a node that sends only changes said. */
type Said = { node: string; value: Value };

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

/** What began a wait while priming, for what the queue hands on to be known as the same. */
type Primed = Pick<Message, 'from' | 'said' | 'read'>;

/** A pending deadline, kept over a restart: when it is due, what it will send, and when that was said; `primed` when priming began it and the queue has yet to. */
type Deadline = { node: string; due: number; value?: Value; topic?: string; event?: boolean; at?: number; primed?: Primed };

/** Something an engine is told as of `at`, in ms: a reading, or what it had sent or waited for before a restart. */
type Told = { at: number; tell: (engine: AutomationEngine) => void };

/** Of two told as of the same moment, the first stays first. */
const byTime = (a: Told, b: Told) => a.at === b.at ? 0 : a.at - b.at;

/** What a node that waits (`WAIT_SETTINGS`) last sent on. */
type Passed = Pick<Message, 'value' | 'topic' | 'at' | 'event'>;

/** What an engine leaves for the next one of its automation, over a restart. */
export type Kept = {
  deadlines: Deadline[];
  /** What each node that sends only changes last sent. */
  sent: Record<string, Value>;
  /** What each node that waits last sent on, as it was told to the nodes after it; one that is not here has sent nothing. 0.6.2-dev.8 and older did not keep it. */
  passed?: Record<string, Passed>;
  /** When each throttle last sent, in ms, by the clock: `at` in `passed` is the reading's own time. Kept by the versions that keep `passed`. */
  throttled?: Record<string, number>;
};

/** What an engine leaves for the one that runs its automation once that is changed. */
export type HandedOver = {
  /**
   * `began` is when the wait began, in ms, where the node's own wait does not say it; `otherwise` the
   * senders that tell a timer something else since the change.
   */
  deadlines: (Deadline & { began?: number; otherwise?: Set<string> })[];
  sent: Record<string, Value>;
  passed?: Record<string, Passed>;
  throttled?: Record<string, number>;
  /** The nodes the change has told something else: they start from their readings alone, a throttle from when it last sent too. */
  anew: Set<string>;
};

/** What a timer or held node waited for before a restart; `over` once a later reading ended that wait, unless a held one is told true after it. */
type KeptWait = { due: number; began: number; otherwise?: Set<string>; over?: boolean };

/**
 * What an automation changed from `was` to `next` takes over of what it kept: the deadlines of the
 * nodes that keep their kind, and what those had sent that are told the same as before. A held node
 * that is told something else waits anew; a timer waits on, unless a sender that tells it something
 * else now says true (`otherwise`). A node given another time to wait waits that long from when
 * its wait began, until now at the earliest; one whose old time ran out while nothing ran is no less
 * late for a shorter one. A throttle keeps when it last sent, whatever it is told.
 */
export const handedOver = (kept: Kept, was: Automation, next: Automation, now: number): HandedOver => {
  const anew = toldOtherwise(was, next);
  const deadlines = kept.deadlines.flatMap((deadline) => {
    const before = was.nodes.get(deadline.node);
    const node = next.nodes.get(deadline.node);
    if (!before || node?.type !== before.type) return [];
    if (node.type === 'held' && anew.has(node.id)) return [];
    const setting = WAIT_SETTINGS[node.type];
    if (!setting) return [deadline];
    const waited = before.config[setting] as number;
    const longer = (node.config[setting] as number) - waited;
    const otherwise = node.type === 'timer' ? sendersOtherwise(was, next, anew, node.id) : undefined;
    return [{
      ...deadline,
      ...(longer ? { due: Math.max(Math.min(now, deadline.due), deadline.due + longer), began: deadline.due - waited } : {}),
      ...(otherwise?.size ? { otherwise } : {}),
    }];
  });
  const only = <T>(of: Record<string, T>, keep: (id: string) => boolean) => Object.fromEntries(Object.entries(of).filter(([id]) => keep(id)));
  const asBefore = (id: string) => next.nodes.has(id) && !anew.has(id);
  return {
    deadlines,
    sent: only(kept.sent, asBefore),
    ...(kept.passed ? { passed: only(kept.passed, asBefore) } : {}),
    ...(kept.throttled ? { throttled: only(kept.throttled, (id) => next.nodes.get(id)?.type === 'throttle' && was.nodes.get(id)?.type === 'throttle') } : {}),
    anew,
  };
};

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
  /** A link out's message, for every link in of that name of the same owner's. */
  link?(name: string, message: Message): void;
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

/** `order` counts the timers as they are set: of two due at the same moment, the first set goes first. */
type Timer = { due: number; order: number; cancel: () => void; message?: Message; /** Priming began it. */ primed?: boolean };

type NodeState = {
  value?: Value;
  at?: number;
  messages: number;
  problem?: string;
  /** What a true-or-false node last sent, an aggregate's last result. */
  last?: Value;
  /** What `last` was before a restart, if anything, until the node hears something once primed. */
  before?: { last?: Value };
  /** The last thing it said while priming or in a rehearsal, when it sends only changes. */
  said?: Said;
  /** The latest value of each node wired in. */
  inputs: Map<string, Value>;
  /** What it last sent on each output, and when. */
  byOutput: Map<string, { value: Value; at: number }>;
  timers: Timer[];
  /** A clock's `every` slot, its `at`'s day. */
  slot?: number;
  day?: string;
  /** When a throttle last sent. */
  sent?: number;
  /** When what a throttle last sent was said, where a quiet message was told as sent at the end of its time. */
  quietly?: number;
  /** What a node that waits last sent on. */
  passed?: Passed;
};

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

/** Whether an event's type is one `pattern` names: its words, where `*` is any one word and `#` any number of them. */
export const eventMatches = (pattern: string, type: string): boolean => {
  const want = pattern.split('.');
  const have = type.split('.');
  const match = (i: number, j: number): boolean => {
    if (i === want.length) return j === have.length;
    if (want[i] === '#') return match(i + 1, j) || (j < have.length && match(i, j + 1));
    return j < have.length && (want[i] === '*' || want[i] === have[j]) && match(i + 1, j + 1);
  };
  return match(0, 0);
};

/** A value of an event's data as text, as `with` names it. */
const dataText = (value: unknown): string | undefined => value === undefined || value === null ? undefined : typeof value === 'object' ? JSON.stringify(value) : String(value);

/** Whether two messages a node was told bring the same news (`giveWay`). */
const sameNews = (a: Message, b: Message): boolean =>
  a.from === b.from && a.said?.node === b.said?.node && (a.said ? same(a.said.value, b.said!.value) : a.topic === b.topic && a.read === b.read);

/** Text with `${value}` and `${topic}` filled in from a message. */
const filled = (template: string, value: Value, topic: string): string => template.replaceAll('${value}', valueText(value) ?? '').replaceAll('${topic}', topic);

export class AutomationEngine {
  private readonly states = new Map<string, NodeState>();
  /** The latest reading of each endpoint it reads or writes, `<device>/<endpoint>`. */
  private readonly values = new Map<string, { value: Value; at: number }>();
  /** How many timers were set. */
  private timersSet = 0;
  private quiet = false;
  private stopped = false;
  private actions: Promise<void> = Promise.resolve();
  private lastTick?: number;
  /** The files a file node will send once nothing more is written to them, by `<node>\n<path>`: how to call each off. */
  private readonly settling = new Map<string, () => void>();
  /** While priming, the deadlines that timer and held nodes waited for in the run before, by node. */
  private readonly kept = new Map<string, KeptWait>();
  /** While priming, what each node had sent by the restart. */
  private sentBefore?: Record<string, Value>;
  /** While priming, each node that waits, is told the same as before and of which it is known what it had sent on: that, or nothing. */
  private readonly resumed = new Map<string, Passed | undefined>();
  /** While priming, what each node that waits was told, for `judge`. */
  private told?: Map<string, Message[]>;
  /** In a rehearsal (`endOtherwise`): what each timer it is about was told, and what a node is not told, since it is no news to it. */
  private rehearsal?: { heard: Map<string, Message[]>; noNews(id: string, message: Message): boolean };
  /** Until `caughtUp`, how to go on with what the messages handed on until then decide: a held node's kept wait that a later true reading left in doubt, what a throttle was primed with, a wait that priming began and that is over, what a wait passed on in a rehearsal. */
  private readonly inDoubt: (() => void)[] = [];
  /** Whether `caughtUp` was told. */
  private heardAll = false;
  /** How late a wait that ran out while nothing ran may be and still be carried out. */
  private maxLateMs = 0;
  /** When it was primed, in ms: a message said by then may have come while nothing ran. */
  private primedAt?: number;
  /** While `prime` takes up where things were. */
  private priming = false;
  /** The throttles that will tell the nodes after them what they were primed with (`throttleGoesOn`): how to call each off. */
  private readonly untold = new Map<string, () => void>();
  /** The files that came empty, by `<node>\n<path>`, sent once they are written. */
  private readonly waiting = new Set<string>();

  constructor(readonly name: string, readonly automation: Automation, private readonly options: EngineOptions) {
    for (const id of automation.nodes.keys()) this.states.set(id, { messages: 0, inputs: new Map(), byOutput: new Map(), timers: [] });
  }

  /** What it reads and writes. */
  reads(): Reads {
    return readsOf(this.automation);
  }

  /**
   * Start from what was true before: each endpoint's latest reading (a press is no state, and is
   * not given), each device's coming or going. Quiet: no action runs.
   *
   * `deadlines` are those the run before a restart waited for, and are taken up: one due by now is
   * carried out at once, logged as late, unless it is later than `maxLateMs`, when the automation
   * starts afresh from its readings. A timer or held node goes by its readings where they came after
   * the wait began: they set the wait again, or end it. An older one does not shorten a timer's wait.
   * A sender in a timer's `otherwise` whose last word is true ends its wait however old that is: the
   * wait began without it. A held one told true last goes on with its wait, which is not carried out
   * before `caughtUp`: only the messages handed on after this tell whether it was false in between. A
   * false before that true tells nothing, since an `and`, `or` or `aggregate` answers from part of its
   * inputs until each has had its reading.
   *
   * `sent` is what the nodes had sent by then: a message from before now, handed on after this, is a
   * change to a node when it differs from that. Without it, only what differs from the readings is. A
   * held node that had sent true and is still told so does not wait again, nor does a node after one
   * that ends priming with what it had sent (`judge`). The nodes in `anew` are not judged by it.
   *
   * `passed` is what each node that waits had sent on, told to the nodes after it in its turn among the
   * readings. `throttled` is when the throttles last sent, which their time counts from.
   */
  prime(
    seeds: { values?: Map<string, { value: Value; at: number }>; online?: Map<string, boolean> },
    { deadlines = [], sent, passed, throttled = {}, anew, maxLateMs = Infinity }: Partial<HandedOver> & { maxLateMs?: number } = {},
  ): void {
    this.priming = true;
    this.maxLateMs = maxLateMs;
    this.sentBefore = sent;
    this.told = new Map();
    for (const deadline of deadlines) {
      const node = this.automation.nodes.get(deadline.node);
      if (node?.type !== 'timer' && node?.type !== 'held') continue;
      const { due, began = due - (node.config[WAIT_SETTINGS[node.type]!] as number), otherwise } = deadline;
      this.kept.set(node.id, { due, began, otherwise });
    }
    const told: Told[] = [];
    const lastSent = (id: string) => {
      const waits = deadlines.find((deadline) => deadline.node === id);
      const at = throttled[id] ??
        (waits && this.automation.nodes.get(id)?.type === 'throttle' ? waits.due - (this.automation.nodes.get(id)!.config.for as number) : undefined);
      // The clock may have been set back since.
      return at === undefined ? undefined : Math.min(at, this.options.now());
    };
    for (const node of passed ? this.automation.nodes.values() : []) {
      if (!WAIT_SETTINGS[node.type] || anew?.has(node.id)) continue;
      const last = passed![node.id];
      this.resumed.set(node.id, last);
      if (last) told.push({ at: last.at, tell: (engine) => engine.send(node, { ...last, hops: 0, known: true }, last.value) });
    }
    for (const node of this.automation.nodes.values()) {
      if (node.type === 'throttle' && !anew?.has(node.id)) this.state(node.id).sent = lastSent(node.id);
    }
    for (const [key, { value, at }] of seeds.values ?? []) {
      const [device, endpoint] = key.split('/');
      told.push({ at, tell: (engine) => engine.handleNow({ device, endpoint, value, at }) });
    }
    for (const [device, online] of seeds.online ?? []) {
      const at = this.options.now();
      told.push({ at: Infinity, tell: (engine) => engine.handleNow({ device, online, at }) });
    }
    told.push({ at: Infinity, tell: (engine) => engine.tickBetween(this.options.localTime(this.options.now())) });
    // In the order they came, so that what a node was told last is what it goes by.
    told.sort(byTime);
    let throttles: { node: Node; message: Message }[] = [];
    this.inQuiet(() => {
      for (const { tell } of told) tell(this);
      throttles = this.judge(new Set(deadlines.filter(({ node, due }) => this.resumed.has(node) || !this.tooLate(due)).map(({ node }) => node)), anew);
    });
    // One told something else has let the nodes after it know its readings, and still sends no sooner than it would have.
    for (const id of anew ?? []) {
      const last = lastSent(id);
      if (last !== undefined) this.state(id).sent = Math.max(last, this.state(id).sent ?? last);
    }
    this.endOtherwise(told, deadlines, anew);
    for (const deadline of deadlines) this.takeUp(deadline);
    for (const { node, message } of throttles) this.throttleGoesOn(node, message);
    this.kept.clear();
    this.sentBefore = undefined;
    // A window goes by the clock alone: one that opened or closed meanwhile is not caught up.
    for (const node of sent ? this.automation.nodes.values() : []) {
      if (node.type === 'between' || anew?.has(node.id)) continue;
      const state = this.state(node.id);
      // Told nothing, as when a press, a line or a delay that still waits feeds it, or still waiting
      // to send: it is where it was.
      if (state.last === undefined) state.last = sent![node.id];
      state.before = { last: sent![node.id] };
    }
    this.primedAt = this.options.now();
    this.priming = false;
    this.inQuiet(() => {
      // Too late to be carried out, and still what the node would have sent on by now.
      for (const deadline of deadlines.filter(({ due }) => this.tooLate(due)).sort((a, b) => a.due - b.due)) {
        const node = this.automation.nodes.get(deadline.node);
        if (!node || !this.resumed.has(node.id) || node.type === 'timer' || node.type === 'held') continue;
        if (node.type === 'throttle') Object.assign(this.state(node.id), { sent: deadline.due, quietly: deadline.at ?? 0 });
        this.send(node, this.waitedWith(deadline), deadline.value ?? null);
      }
    });
    this.resumed.clear();
  }

  /**
   * The end of priming, once every node has heard its readings: which of them begin a wait. Only the
   * last thing a node that sends only changes said counts, since an `and`, `or` or `aggregate` answers
   * from part of its inputs until each has had its reading; and it is news only when it is not what
   * the node had sent before. What a node before it had sent on already is none. A node told no news is
   * where it was: what it waited for is in the kept deadlines; `waiting` are the nodes these are of, those too
   * late to be taken up aside when `resumed` does not say what the node had sent on.
   * Where it is not kept when something was sent, it is told as of now: a wait after it goes by its kept
   * deadline, which is never later than one from now.
   *
   * The answer is what the throttles that go on from what they had sent (`resumed`), and have no kept
   * deadline, were told that is news and came since then.
   */
  private judge(waiting: Set<string>, anew?: Set<string>): { node: Node; message: Message }[] {
    const told = this.told!;
    const latest = ({ said }: Message) => !said || this.state(said.node).said === said;
    const news = (message: Message) => {
      if (!message.said) return !message.known;
      const before = this.sentBefore?.[message.said.node];
      return latest(message) && (before === undefined || !same(message.said.value, before));
    };
    // What one node sends on may settle what a later one was told.
    const judged = new Set<string>();
    const known = { known: true, at: this.options.now() };
    for (let again = this.sentBefore !== undefined; again;) {
      again = false;
      for (const [id, messages] of told) {
        if (judged.has(id) || anew?.has(id)) continue;
        const node = this.automation.nodes.get(id)!;
        if (messages.some(news)) continue;
        judged.add(id);
        again = true;
        if (node.type === 'timer') this.timerAsBefore(node, { ...messages.at(-1)!, ...known });
        else if (!this.resumed.has(id)) {
          // What it had sent on was not kept (`Kept`): the last it was told, unless it still waits to send that.
          const last = messages.findLast(latest);
          if (last && !waiting.has(id)) this.send(node, { ...last, ...known }, last.value);
        }
      }
    }
    this.told = undefined;
    const throttles: { node: Node; message: Message }[] = [];
    for (const [id, messages] of told) {
      const node = this.automation.nodes.get(id)!;
      if (node.type === 'throttle' && this.resumed.has(id)) {
        const { sent = -Infinity } = this.state(id);
        const message = messages.findLast((each) => news(each) && each.at > sent);
        // Its kept deadline sends the last it had heard, and gives way to what the queue hands on.
        if (message && !waiting.has(id)) throttles.push({ node, message });
        continue;
      }
      if (node.type === 'timer') {
        const kept = this.kept.get(id);
        if (kept?.otherwise && this.oneSaysTrue(kept.otherwise, messages)) kept.over = true;
        continue;
      }
      for (const message of messages) if (anew?.has(id) ? latest(message) : news(message)) this.receive(node, this.state(id), message);
    }
    return throttles;
  }

  /**
   * Whether what one of `senders` said last is true, of the `messages` a node was told. An `and`, `or` or
   * `aggregate` answers from part of its inputs until each has had its reading: only its latest counts.
   */
  private oneSaysTrue(senders: Set<string>, messages: Message[]): boolean {
    const latest = ({ said }: Message) => !said || this.state(said.node).said === said;
    return [...senders].some((from) => truthy(messages.findLast((message) => message.from === from && latest(message))?.value));
  }

  /** The nodes whose messages reach the node `id`, through others or not. */
  private allBefore(id: string): Set<string> {
    const before = new Set<string>();
    const add = (to: string) => {
      for (const from of this.automation.senders.get(to) ?? []) {
        if (before.has(from)) continue;
        before.add(from);
        add(from);
      }
    };
    add(id);
    return before;
  }

  /**
   * While priming: also end the kept wait of a timer when a sender in its `otherwise` says true to it by
   * what a delay, debounce or throttle that is told something else has passed on by now. Priming does not
   * send that, since the queue may hand it on yet. So the automation is rehearsed: another engine of it is
   * told what `told` says as time goes by until now, and is stopped before any action starts. A timer that
   * says true there waits for what it waits for there, if anything, and no shorter than it did.
   *
   * Not so where a node before the timer says something else here than there, as an `or` of a delay and a
   * sensor may: it would take the next false for what it said last, and the timer would never hear it.
   */
  private endOtherwise(told: Told[], deadlines: HandedOver['deadlines'], anew?: Set<string>): void {
    const passesLater = (id: string) => ['delay', 'debounce', 'throttle'].includes(this.automation.nodes.get(id)!.type);
    const changed = [...this.kept].flatMap(([id, kept]) => {
      if (!kept.otherwise || this.tooLate(kept.due)) return [];
      const before = [...this.allBefore(id)].filter((each) => anew?.has(each));
      return before.some(passesLater) ? [{ id, kept, otherwise: kept.otherwise, before }] : [];
    });
    if (!changed.length) return;
    const until = this.options.now();
    let now = -Infinity;
    const waits = new Set<{ due: number; fn: () => void }>();
    const other = new AutomationEngine(this.name, this.automation, {
      now: () => now,
      schedule: (fn, ms) => {
        const wait = { due: now + ms, fn };
        waits.add(wait);
        return () => waits.delete(wait);
      },
      localTime: this.options.localTime,
      act: () => Promise.resolve(),
    });
    const heard = new Map(changed.map(({ id }): [string, Message[]] => [id, []]));
    const saysAsBefore = (id: string) => {
      const [said, before] = [this.state(id).said, this.sentBefore?.[id]];
      return said !== undefined && before !== undefined && same(said.value, before);
    };
    // What a node that is told the same as before had sent on is told for it (`passed`).
    other.rehearsal = {
      heard,
      noNews: (id, { said, at }) => this.resumed.has(id) && ((said !== undefined && saysAsBefore(said.node)) || at <= (this.state(id).sent ?? -Infinity)),
    };
    const goOnTo = (at: number) => {
      for (;;) {
        let next: { due: number; fn: () => void } | undefined;
        for (const wait of waits) if (wait.due <= at && (!next || wait.due < next.due)) next = wait;
        if (!next) break;
        waits.delete(next);
        now = next.due;
        next.fn();
      }
      now = at;
    };
    // What the nodes that are told the same as before waited for goes on there, too.
    const waited = deadlines.flatMap((deadline): Told[] => {
      const node = this.automation.nodes.get(deadline.node);
      if (!node || !this.resumed.has(node.id)) return [];
      const { due, began = due - (node.config[WAIT_SETTINGS[node.type]!] as number) } = deadline;
      const message = this.waitedWith(deadline);
      const send = (engine: AutomationEngine) =>
        node.type === 'timer' || node.type === 'held' ? engine.sendChange(node, message, node.type === 'held') : engine.sendOn(node, message);
      const tell = (engine: AutomationEngine) => {
        if (node.type !== 'delay') engine.cancelTimers(node);
        engine.after(node, due, () => send(engine), message);
      };
      return [{ at: began, tell }];
    });
    const throttled = [...this.resumed.keys()].flatMap((id): Told[] => {
      const { sent } = this.state(id);
      return sent === undefined ? [] : [{ at: sent, tell: (engine) => engine.state(id).sent = sent }];
    });
    for (const { at, tell } of [...throttled, ...waited, ...told].sort(byTime)) {
      goOnTo(Math.min(at, until));
      tell(other);
    }
    goOnTo(until);
    const contradicts = (id: string) => {
      const [here, there] = [this.state(id).last, other.state(id).last];
      return here !== undefined && there !== undefined && !same(here, there);
    };
    for (const { id, kept, otherwise, before } of changed) {
      const { last, timers } = other.state(id);
      // One that has gone off there by now has nothing against the wait it has here.
      if (last !== true || !other.oneSaysTrue(otherwise, heard.get(id)!) || before.some(contradicts)) continue;
      kept.over = true;
      const node = this.automation.nodes.get(id)!;
      this.cancelTimers(node);
      for (const timer of timers) {
        // A wait a press began, say, is not shortened.
        const due = Math.max(timer.due, kept.due);
        this.after(node, due, () => this.sendChange(node, this.waitedWith({ node: id, due }), false));
      }
      // For the next engine of it to know, unless the queue hands on something to send.
      const passed = before.filter(passesLater).map((each) => ({ state: this.state(each), last: other.state(each).passed }));
      this.inDoubt.push(() => {
        for (const { state, last } of passed) state.passed ??= last;
      });
    }
    other.stop();
  }

  /**
   * While priming: what a throttle was told since it last sent waits until its time is over. When it is
   * over by now, the queue hands the same on, for the throttle to send at once. Where it does not, as
   * when it had done so just before EiN was killed, the nodes after the throttle are told it quietly,
   * once the queue is empty (`caughtUp`) and it is too late to act: it may have been acted on already.
   */
  private throttleGoesOn(node: Node, message: Message): void {
    const state = this.state(node.id);
    const { sent } = state;
    const due = Math.max(message.at, (sent ?? -Infinity) + (node.config.for as number));
    if (due > this.options.now()) return void this.after(node, due, () => this.sendOn(node, message), message);
    const tell = () => {
      this.untold.delete(node.id);
      if (state.sent !== sent) return;
      state.sent = due;
      this.inQuiet(() => this.send(node, { ...message, at: due }, message.value));
    };
    if (this.tooLate(due)) this.inDoubt.push(tell);
    else if (Number.isFinite(this.maxLateMs)) this.untold.set(node.id, this.options.schedule(tell, due + this.maxLateMs - this.options.now()));
  }

  /** While priming: put a timer back where it was before the restart, waiting or not. */
  private timerAsBefore(node: Node, message: Message): void {
    const kept = this.kept.get(node.id);
    const was = kept && this.tooLate(kept.due) ? false : this.sentBefore![node.id];
    if (!kept && was === undefined) return;
    this.cancelTimers(node);
    if (kept) kept.over = false;
    if (was !== undefined) this.sendChange(node, { ...message, at: this.resumed.get(node.id)?.at ?? message.at }, truthy(was));
  }

  /**
   * Every message that came while nothing ran has been handed on: the held nodes whose wait a later
   * true reading left in doubt (`prime`) go on with it, those a message ended aside, the throttles
   * that were handed on nothing with what they were primed with, the waits that priming began and that
   * are over are carried out, and what waits passed on in a rehearsal is kept (`endOtherwise`).
   */
  caughtUp(): void {
    if (this.stopped) return;
    this.heardAll = true;
    for (const goOn of this.inDoubt.splice(0)) goOn();
  }

  /** A device's reading, press, or coming and going. */
  handle(event: DeviceEvent, options: { quiet?: boolean } = {}): void {
    if (this.stopped) return;
    if (options.quiet) this.inQuiet(() => this.handleNow(event));
    else this.handleNow(event);
  }

  /**
   * An event of EiN, to each event in whose pattern names its type, about a node under its folder,
   * with the data it asks for. Whether the owner may read the node is the service's to judge first.
   */
  handleEvent(event: FactEvent, options: { quiet?: boolean } = {}): void {
    if (this.stopped) return;
    const handle = () => {
      for (const node of this.automation.nodes.values()) {
        if (node.type !== 'event-in' || !eventMatches(node.config.event as string, event.type)) continue;
        const under = node.config.under as string | undefined;
        if (under && under !== '/' && event.subject !== under && !event.subject.startsWith(`${under}/`)) continue;
        const wanted = Object.entries((node.config.with as Record<string, string> | undefined) ?? {});
        const missing = wanted.find(([key, text]) => dataText(event.data?.[key]) !== text);
        if (missing) {
          if (!this.quiet) this.options.trace?.({ node: node.id, value: event.subject, skipped: `its ${missing[0]} is not ${missing[1]}` });
          continue;
        }
        this.send(node, { value: event.subject, topic: event.type, at: event.at, event: true, hops: 0 }, event.subject);
      }
    };
    if (options.quiet) this.inQuiet(handle);
    else handle();
  }

  /** What the clock says at `now`: called every few seconds. */
  tick(now: number): void {
    if (this.stopped) return;
    const before = this.lastTick;
    this.lastTick = now;
    const local = this.options.localTime(now);
    const earlier = before === undefined ? undefined : this.options.localTime(before);
    for (const node of this.automation.nodes.values()) {
      if (node.type !== 'clock') continue;
      const state = this.state(node.id);
      const every = node.config.every as number | undefined;
      if (every !== undefined) {
        const slot = Math.floor(now / every);
        const was = state.slot;
        state.slot = slot;
        if (was === undefined || slot === was) continue;
      } else {
        const { minute: at, comes } = this.timeToday(node, 'at', now, local);
        const days = node.config.days as number[] | undefined;
        if (!comes || !earlier || state.day === local.day || local.minute < at) continue;
        // Passed since the last tick: earlier today before it, or yesterday.
        if (earlier.day === local.day && earlier.minute >= at) continue;
        state.day = local.day;
        if (days && !days.includes(local.weekday)) continue;
      }
      this.options.log?.({ node: node.id, kind: 'clock', value: hhmm(local.minute) });
      this.send(node, { value: hhmm(local.minute), topic: 'clock', at: now, hops: 0 }, hhmm(local.minute));
    }
    this.tickBetween(local);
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
          if (!this.stopped) this.send(node, { value: event.path, topic: event.folder, at: this.options.now(), event: true, hops: 0 }, event.path);
        }, FILE_SETTLE_MS),
      );
    }
  }

  /** A button node pressed. */
  press(id: string): void {
    const node = this.automation.nodes.get(id);
    if (!node || node.type !== 'button') throw new Error(`${this.name} has no button ${id}`);
    const value = (node.config.value as Value | undefined) ?? true;
    this.send(node, { value, topic: 'button', at: this.options.now(), event: true, hops: 0 }, value);
  }

  /** A link out's message, sent from one of the same owner's automations. */
  link(name: string, message: Message): void {
    if (this.stopped || message.hops > MAX_HOPS) return;
    for (const node of this.automation.nodes.values()) {
      // The nodes and the start it goes by are of the automation it came from.
      if (node.type === 'link-in' && node.config.name === name) this.send(node, { ...message, said: undefined, read: undefined }, message.value);
    }
  }

  /** What each node last did. */
  status(): Record<string, AutomationNodeStatus> {
    const iso = (ms?: number) => ms === undefined ? undefined : new Date(ms).toISOString();
    return Object.fromEntries([...this.states].map(([id, state]) => {
      const due = state.timers.length ? Math.min(...state.timers.map((timer) => timer.due)) : undefined;
      return [id, {
        ...(state.value !== undefined ? { value: state.value } : {}),
        ...(state.at !== undefined ? { at: iso(state.at) } : {}),
        ...(state.byOutput.size ? { outputs: Object.fromEntries([...state.byOutput].map(([output, sent]) => [output, { value: sent.value, at: iso(sent.at)! }])) } : {}),
        ...(due !== undefined ? { due: iso(due) } : {}),
        ...(state.problem ? { problem: state.problem } : {}),
        messages: state.messages,
      }];
    }));
  }

  /** Once the actions begun so far are done, and what they set going has been sent on. */
  settled(): Promise<void> {
    return this.actions;
  }

  /** The deadlines it waits for, to be kept over a restart, in the order they were set. */
  pending(): Deadline[] {
    const timers = [...this.states].flatMap(([node, state]) => state.timers.map((timer) => ({ node, timer })));
    return timers.sort((a, b) => a.timer.order - b.timer.order).map(({ node, timer }) => (
      {
        node,
        due: timer.due,
        ...(timer.message ? { value: timer.message.value, topic: timer.message.topic, at: timer.message.at, ...(timer.message.event ? { event: true } : {}) } : {}),
        ...(timer.primed && timer.message ? { primed: { from: timer.message.from, said: timer.message.said, read: timer.message.read } } : {}),
      }
    ));
  }

  /** What each node that sends only changes last sent, to be kept over a restart. */
  sent(): Record<string, Value> {
    return Object.fromEntries([...this.states].flatMap(([node, state]) => {
      const { last } = state.before ?? state;
      return last === undefined ? [] : [[node, last]];
    }));
  }

  /** Everything to be kept over a restart. */
  keeps(): Kept {
    const states = [...this.states];
    return {
      deadlines: this.pending(),
      sent: this.sent(),
      passed: Object.fromEntries(states.flatMap(([node, { passed }]) => passed ? [[node, passed]] : [])),
      throttled: Object.fromEntries(states.flatMap(([node, { sent }]) => sent === undefined ? [] : [[node, sent]])),
    };
  }

  /** What the engine of the automation once changed to `next` takes over (`handedOver`). */
  handOver(next: Automation): HandedOver {
    return handedOver(this.keeps(), this.automation, next, this.options.now());
  }

  /** What a kept deadline sends, as of when it is due. */
  private waitedWith({ node, due, value = null, topic = node, event }: Deadline): Message {
    return { value, topic, at: due, ...(event ? { event } : {}), hops: 0 };
  }

  /** Take up a deadline of the run before a restart, unless it is too late or its node's readings settled it. */
  private takeUp(deadline: Deadline): void {
    const node = this.automation.nodes.get(deadline.node);
    if (!node || this.tooLate(deadline.due)) return;
    const { timers } = this.state(node.id);
    const message = this.waitedWith(deadline);
    switch (node.type) {
      case 'delay':
      case 'debounce':
      case 'throttle': {
        // Set already by the reading that began it, or for a debounce or throttle, which wait once, by a later one.
        const set = timers.find((timer) => node.type === 'delay' ? timer.due === deadline.due && timer.message?.value === message.value : timer.due >= deadline.due);
        if (set) {
          // Heard before the restart, so the queue does not hand it on.
          if (set.due === deadline.due && !deadline.primed) set.primed = false;
          return;
        }
        if (node.type !== 'delay') this.cancelTimers(node);
        const waits = { ...message, at: deadline.at ?? 0, ...deadline.primed };
        if (deadline.primed) this.waitPrimed(node, waits, deadline.due);
        else this.afterOrLate(node, deadline.due, () => this.sendOn(node, message), waits);
        break;
      }
      case 'timer':
      case 'held':
        if (this.kept.get(node.id)?.over) return;
        // A timer set by a reading older than its kept wait: that began with a press, say, which is no reading.
        if (node.type === 'timer' && timers.every((timer) => timer.due < deadline.due)) this.cancelTimers(node);
        else if (timers.length) return;
        this.afterOrLate(node, deadline.due, () => this.sendChange(node, message, node.type === 'held'));
        break;
    }
  }

  private tooLate(due: number): boolean {
    return this.options.now() - due > this.maxLateMs;
  }

  /** `after`, for a deadline that may have passed while nothing ran: one that has says in the log that it is late. */
  private afterOrLate(node: Node, due: number, fn: () => void, message?: Message): Timer {
    const late = due < this.options.now();
    return this.after(node, due, () => {
      if (late) this.options.log?.({ node: node.id, kind: 'late', text: `due ${new Date(due).toISOString()}` });
      fn();
    }, message);
  }

  /** Stop: no timer fires and no action starts after this. */
  stop(): void {
    this.stopped = true;
    for (const cancel of this.settling.values()) cancel();
    this.settling.clear();
    for (const cancel of this.untold.values()) cancel();
    this.untold.clear();
    this.waiting.clear();
    for (const state of this.states.values()) {
      for (const timer of state.timers) timer.cancel();
      state.timers = [];
    }
  }

  /** Settles once the actions begun so far are done. */
  async idle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.actions;
      await seen;
    } while (seen !== this.actions);
  }

  private inQuiet(fn: () => void): void {
    const was = this.quiet;
    this.quiet = true;
    try {
      fn();
    } finally {
      this.quiet = was;
    }
  }

  private state(id: string): NodeState {
    return this.states.get(id)!;
  }

  private handleNow(event: DeviceEvent): void {
    // Not one of the very moment it was primed: a simulation is fed at that, and has no queue.
    const read = this.priming || event.at < (this.primedAt ?? -Infinity) ? { read: event.at } : {};
    if (event.endpoint === undefined) {
      if (typeof event.online !== 'boolean') return;
      for (const node of this.automation.nodes.values()) {
        if (node.type === 'online' && node.config.device === event.device) {
          this.sendChange(node, { value: event.online, topic: event.device, at: event.at, ...read, hops: 0 }, event.online);
        }
      }
      return;
    }
    if (event.value === undefined) return;
    const key = `${event.device}/${event.endpoint}`;
    if (!event.event) this.values.set(key, { value: event.value, at: event.at });
    for (const node of this.automation.nodes.values()) {
      if (node.type !== 'device' || node.config.endpoint !== key) continue;
      const only = node.config.is as Value | undefined;
      if (only !== undefined && !same(event.value, only)) {
        if (!this.quiet) this.options.trace?.({ node: node.id, value: event.value, skipped: `only ${JSON.stringify(only)} is passed on` });
        continue;
      }
      this.send(node, { value: event.value, topic: key, at: event.at, ...read, ...(event.event ? { event: true } : {}), hops: 0 }, event.value);
    }
  }

  private tickBetween(local: LocalTime): void {
    for (const node of this.automation.nodes.values()) {
      if (node.type !== 'between') continue;
      const now = this.options.now();
      const from = this.timeToday(node, 'from', now, local).minute;
      const until = this.timeToday(node, 'until', now, local).minute;
      const inside = inWindow(local, from, until, node.config.days as number[] | undefined);
      this.sendChange(node, { value: inside, topic: 'clock', at: now, hops: 0 }, inside);
    }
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
    const next: Message = { ...message, value, hops: message.hops + 1, from: node.id };
    if (next.hops > MAX_HOPS) {
      state.problem = 'a message went round too many nodes and was dropped';
      return;
    }
    if (WAIT_SETTINGS[node.type]) state.passed = { value, topic: message.topic, at: message.at, ...(message.event ? { event: true } : {}) };
    const outputs = output !== undefined ? [output] : node.kind.boolean ? ['out', truthy(value) ? 'true' : 'false'] : ['out'];
    if (!this.quiet) this.options.trace?.({ node: node.id, value, outputs });
    for (const each of outputs) {
      state.byOutput.set(each, { value, at: message.at });
      for (const target of node.wires[each] ?? []) this.deliver(target, node.id, next);
    }
  }

  /** Send on, now, what a delay, debounce or throttle has waited with. */
  private sendOn(node: Node, message: Message): void {
    const at = this.options.now();
    if (node.type === 'throttle') Object.assign(this.state(node.id), { sent: at, quietly: undefined });
    this.send(node, { ...message, at }, message.value);
  }

  /** Send a true or false only when it changed, unless the node's `every` is set. */
  private sendChange(node: Node, message: Message, value: boolean): void {
    const state = this.state(node.id);
    this.fromBefore(state, message);
    if (state.last === value && !node.config.every) {
      if (!this.quiet) this.options.trace?.({ node: node.id, value, skipped: 'the same as it last sent' });
      return;
    }
    state.last = value;
    this.send(node, this.saying(node, message, value), value);
  }

  /** `message` as what `node` says with it. A node whose `every` is set says nothing of its own. */
  private saying(node: Node, message: Message, value: Value): Message {
    if (node.config.every) return message;
    const said = { node: node.id, value };
    if (this.told || this.rehearsal) this.state(node.id).said = said;
    return { ...message, said };
  }

  /** While priming: leave what a node that waits was told to `judge`. */
  private leaveToJudge(node: Node, message: Message): void {
    const messages = this.told!.get(node.id);
    if (messages) messages.push(message);
    else this.told!.set(node.id, [message]);
  }

  /** Call `fn` at `due`, kept as the node's timer meanwhile; at once, after this turn, when it is due by now. */
  private after(node: Node, due: number, fn: () => void, message?: Message): Timer {
    const state = this.state(node.id);
    const timer: Timer = {
      due,
      order: this.timersSet++,
      message,
      cancel: this.options.schedule(() => {
        state.timers = state.timers.filter((each) => each !== timer);
        if (!this.stopped) fn();
      }, Math.max(0, due - this.options.now())),
    };
    state.timers.push(timer);
    return timer;
  }

  /**
   * The first message a node hears once primed: one said before then came while nothing ran, or was
   * heard already, and what the node had sent before the restart is what it may be a change from.
   */
  private fromBefore(state: NodeState, message: Message): void {
    if (!state.before || this.primedAt === undefined) return;
    if (message.at <= this.primedAt) state.last = state.before.last;
    state.before = undefined;
  }

  /**
   * Send a timer's or held node's `value` at `due`. Quiet and due by now, it is the state the node was
   * already in, set without an action: priming must not switch off a lamp a person switched on long
   * after the motion ended. A node that has yet to send it, since it still waited when the engine
   * stopped or the wait began and ran out after that, does so now, unless it is too late.
   */
  private when(node: Node, message: Message, due: number, value: boolean): void {
    const send = () => this.sendChange(node, { ...message, at: this.options.now() }, value);
    if (!this.quiet || due > this.options.now()) return void this.afterOrLate(node, due, send);
    const kept = this.kept.get(node.id);
    // What it waited for may have begun after its latest reading: with a press, say.
    const last = kept ? Math.max(due, kept.due) : due;
    // While priming, a node's state is not yet what it sent: only a kept deadline tells.
    const unsent = kept !== undefined || (this.primedAt !== undefined && this.state(node.id).last === !value);
    if (unsent && !this.tooLate(last)) this.afterOrLate(node, last, send);
    else this.sendChange(node, { ...message, at: last }, value);
  }

  /** Until `caughtUp`: a wait due at `due` that is gone on with then, unless what is handed on until then ends it. */
  private leaveInDoubt(node: Node, due: number, goOn: () => void, message?: Message): Timer {
    const state = this.state(node.id);
    const timer: Timer = { due, order: this.timersSet++, message, cancel: () => {} };
    state.timers.push(timer);
    this.inDoubt.push(() => {
      if (!state.timers.includes(timer)) return;
      state.timers = state.timers.filter((each) => each !== timer);
      goOn();
    });
    return timer;
  }

  /**
   * A delay's or debounce's wait that priming begins. The queue may hand on what began it, for it to
   * give way to (`giveWay`), so it is not carried out before `caughtUp`.
   */
  private waitPrimed(node: Node, message: Message, due: number): void {
    const again = () => this.waitPrimed(node, message, due);
    const timer: Timer = !this.heardAll && due <= this.options.now()
      ? this.leaveInDoubt(node, due, again, message)
      : this.afterOrLate(node, due, () => timer.primed && !this.heardAll ? again() : this.sendOn(node, message), message);
    timer.primed = true;
  }

  /**
   * Once primed: a delay's or debounce's waits that priming began give way to `message`, which came
   * before then, when it brings the same news: what the same node that sends only changes said, whichever
   * reading made it, since only the first that did is passed on; or else the same reading. The answer is
   * whether one goes on in its stead: when `message`, due at `due`, is too old to act and the wait, kept
   * over another restart and due then too, is not.
   */
  private giveWay(node: Node, message: Message, due: number): boolean {
    if (this.priming || message.read === undefined) return false;
    const state = this.state(node.id);
    const begun = state.timers.filter(({ primed, message: began }) => primed && began && sameNews(began, message));
    const instead = this.stale(due) ? begun.filter((timer) => timer.due === due) : [];
    if (instead.length) {
      // Heard now: what the queue hands on after this does not begin it again.
      for (const timer of instead) timer.primed = false;
      return true;
    }
    for (const timer of begun) timer.cancel();
    state.timers = state.timers.filter((timer) => !begun.includes(timer));
    return false;
  }

  /**
   * While priming: a held node's kept wait, due at `due`, stands when the node is told true later,
   * and nothing is sent before `caughtUp`: the node may have been told false in between.
   */
  private keptInDoubt(node: Node, message: Message, due: number): void {
    const tooLate = this.tooLate(due);
    this.leaveInDoubt(node, due, () => {
      if (tooLate) this.inQuiet(() => this.sendChange(node, { ...message, at: due }, true));
      else this.afterOrLate(node, due, () => this.sendChange(node, { ...message, at: this.options.now() }, true));
    });
  }

  /** While priming: a reading that ends what a timer or held node waits for, when it came after that wait began. */
  private endKept(node: Node, at: number): void {
    const kept = this.kept.get(node.id);
    if (kept && at > kept.began) kept.over = true;
  }

  private cancelTimers(node: Node): void {
    const state = this.state(node.id);
    for (const timer of state.timers) timer.cancel();
    state.timers = [];
  }

  /** Whether a debounce or throttle waits with something said after a quiet message, which then is no news to it. */
  private supersededBy(state: NodeState, message: Message): boolean {
    return this.quiet && !this.told && state.timers.some((timer) => (timer.message?.at ?? 0) > message.at);
  }

  /** Whether a delay or debounce that a quiet message sets would be due by now. */
  private stale(due: number): boolean {
    return this.quiet && due <= this.options.now();
  }

  /**
   * Once primed: tell the nodes after a delay or debounce, quietly, what it would have sent at `due`, unless
   * it has sent something since: an old reading said again, as a broker's retained one, is no change. While
   * priming nothing is told: what it had sent on is known, and what came meanwhile is handed on after it.
   */
  private sendStale(node: Node, message: Message, due: number): void {
    if (this.primedAt === undefined || due <= (this.state(node.id).passed?.at ?? -Infinity)) return;
    this.send(node, { ...message, at: due }, message.value);
  }

  private deliver(id: string, from: string, message: Message): void {
    const node = this.automation.nodes.get(id);
    if (!node) return;
    if (this.rehearsal?.noNews(id, message)) return;
    this.rehearsal?.heard.get(id)?.push(message);
    const state = this.state(id);
    state.messages++;
    state.inputs.set(from, message.value);
    this.fromBefore(state, message);
    try {
      this.receive(node, state, message);
    } catch (error) {
      state.problem = error instanceof Error ? error.message : String(error);
      if (!this.quiet) this.options.log?.({ node: id, kind: 'error', text: state.problem });
    }
  }

  private wiredIn(node: Node, state: NodeState): Value[] {
    return (this.automation.senders.get(node.id) ?? []).filter((id) => state.inputs.has(id)).map((id) => state.inputs.get(id)!);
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
        const values = senders.map((id) => truthy(state.inputs.get(id)));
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
        for (const id of this.automation.senders.get(node.id) ?? []) names[nameOfSender(id)] = state.inputs.get(id);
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
        return this.send(node, this.saying(node, message, result), result);
      }
      case 'set': {
        const wanted = config.value as Value;
        const result = typeof wanted === 'string' && wanted.includes('${') ? filled(wanted, value, message.topic) : wanted;
        return this.send(node, message, result);
      }
      case 'delay': {
        if (this.told) return this.leaveToJudge(node, message);
        const due = message.at + (config.for as number);
        if (this.giveWay(node, message, due)) return;
        if (this.stale(due)) return this.sendStale(node, message, due);
        if (this.priming) return this.waitPrimed(node, message, due);
        this.after(node, due, () => this.sendOn(node, message), message);
        return;
      }
      case 'debounce': {
        if (this.told) return this.leaveToJudge(node, message);
        const due = message.at + (config.for as number);
        if (this.giveWay(node, message, due)) return;
        if (this.supersededBy(state, message)) return;
        this.cancelTimers(node);
        if (this.stale(due)) return this.sendStale(node, message, due);
        if (this.priming) return this.waitPrimed(node, message, due);
        this.after(node, due, () => this.sendOn(node, message), message);
        return;
      }
      case 'throttle': {
        // What it is told as known does not begin its time.
        if (this.told && (message.known || this.resumed.has(node.id))) return this.leaveToJudge(node, message);
        const now = this.options.now();
        // Its time counts from when a quiet message came, too.
        const at = this.quiet ? Math.min(message.at, now) : now;
        const due = state.sent === undefined ? at : state.sent + (config.for as number);
        if (this.supersededBy(state, message)) return;
        if (at >= due) {
          state.sent = at;
          state.quietly = undefined;
          // An older value that is due by now, and has yet to be sent, gives way.
          if (!this.quiet) this.cancelTimers(node);
          return this.send(node, message, value);
        }
        if (this.quiet && (at <= state.sent! || due <= now)) {
          // It came in a time that is over by now, and would have been sent at its end, unless what was sent was said later.
          if (at > state.sent!) state.sent = due;
          else if (at <= (state.quietly ?? Infinity)) return;
          state.quietly = at;
          return this.send(node, { ...message, at: state.sent! }, value);
        }
        if (this.told) return this.leaveToJudge(node, message);
        this.cancelTimers(node);
        this.after(node, due, () => this.sendOn(node, message), message);
        return;
      }
      case 'timer': {
        const offAfter = config['off-after'] as number;
        if (this.told) this.leaveToJudge(node, message);
        this.cancelTimers(node);
        if (truthy(value)) {
          this.endKept(node, message.at);
          this.sendChange(node, message, true);
        }
        if (!truthy(value) || message.event) {
          this.when(node, message, message.at + offAfter, false);
        }
        return;
      }
      case 'held': {
        if (!truthy(value)) {
          this.cancelTimers(node);
          this.endKept(node, message.at);
          return this.sendChange(node, message, false);
        }
        if (state.timers.length || state.last === true) return;
        if (this.sentBefore?.[node.id] === true) {
          // The nodes after it are told so as of when it was sent, unless they have been told otherwise.
          if (state.last === undefined && this.resumed.get(node.id)?.value === true) state.last = true;
          else this.sendChange(node, message, true);
          return;
        }
        const due = message.at + (config.for as number);
        const kept = this.kept.get(node.id);
        if (kept && kept.due < due) this.keptInDoubt(node, message, kept.due);
        else this.when(node, message, due, true);
        return;
      }
      case 'control':
        return this.control(node, state, message);
      case 'shell':
      case 'script': {
        if (this.quiet) return;
        const env: Record<string, string> = { VALUE: valueText(value) ?? '', TOPIC: message.topic };
        for (const id of this.automation.senders.get(node.id) ?? []) {
          if (state.inputs.has(id)) env[nameOfSender(id)] = valueText(state.inputs.get(id)!) ?? '';
        }
        const timeoutMs = (config.timeout as number | undefined) ?? SHELL_TIMEOUT_MS;
        const action: Action = node.type === 'script'
          ? { kind: 'script', script: config.script as string, env, timeoutMs }
          : { kind: 'shell', line: config.run as string, env, timeoutMs };
        this.enqueue(node, action, (result) => {
          const sent = { ...message, at: this.options.now() };
          if (typeof result !== 'string') return this.send(node, sent, result ?? null);
          const { sends, rest } = printedOutputs(result, (config.outputs as string[] | undefined) ?? []);
          for (const [output, each] of sends) this.send(node, sent, each, output);
          this.send(node, sent, rest);
        });
        return;
      }
      case 'event-out': {
        if (this.quiet) return;
        const about = config.subject === undefined ? value : typeof config.subject === 'string' ? filled(config.subject, value, message.topic) : config.subject as Value;
        const subject = valueText(about);
        if (!subject?.startsWith('/')) throw new Error(`it would be about ${JSON.stringify(about)}, which is no path: an event is about a node, such as /home/anna/Photos`);
        const data = { value: valueText(value) ?? '', topic: message.topic, automation: this.name };
        this.enqueue(node, { kind: 'event', type: config.event as string, subject, data }, () => this.send(node, { ...message, at: this.options.now() }, subject));
        return;
      }
      case 'link-out':
        if (!this.quiet) this.options.link?.(config.name as string, message);
        return;
      case 'debug':
        if (!this.quiet) this.options.log?.({ node: node.id, kind: 'debug', value, topic: message.topic });
        state.value = value;
        state.at = message.at;
        return;
    }
  }

  /**
   * Write a control: the node's value, else the one that came. A value the control already has is
   * not written again (a toggle always is); the message goes on either way.
   */
  private control(node: Node, state: NodeState, message: Message): void {
    const endpoint = node.config.endpoint as string;
    const wanted = (node.config.value as Value | undefined) ?? message.value;
    const text = valueText(wanted);
    if (text === undefined) return;
    const current = this.values.get(endpoint);
    if (text !== 'toggle' && current && same(current.value, text)) {
      state.problem = undefined;
      return this.send(node, message, wanted);
    }
    if (this.quiet) return;
    this.enqueue(node, { kind: 'control', endpoint, value: text }, () => this.send(node, { ...message, at: this.options.now() }, wanted));
  }

  /** Run an action after those begun before it, and go on with what it answered. */
  private enqueue(node: Node, action: Action, then: (result: Value | void) => void): void {
    const state = this.state(node.id);
    this.actions = this.actions.then(async () => {
      if (this.stopped) return;
      try {
        const result = await this.options.act(node.id, action);
        state.problem = undefined;
        this.options.log?.({ node: node.id, kind: 'action', text: actionText(action) });
        if (!this.stopped) then(result);
      } catch (error) {
        state.problem = error instanceof Error ? error.message : String(error);
        this.options.log?.({ node: node.id, kind: 'error', text: state.problem });
      }
    });
  }
}

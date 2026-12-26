/**
 * An engine that is stopped and started again ends where one that never was does: the same state of every
 * node, the same waits, the same actions, whatever the graph and whenever it is stopped. Random graphs and days, on a
 * fake clock; `SEEDS` and `SEED` in the environment run more of them, or one. And what a change of an automation
 * leaves as it was, and what starts afresh.
 */

import { assert, assertEquals } from '@std/assert';
import { parse } from '@std/yaml';
import type { AutomationValue as Value } from '../lib/api.ts';
import { AutomationEngine, type DeviceEvent, handedOver, type Kept, keptBefore } from '../lib/automations/engine.ts';
import { type Automation, readAutomation } from '../lib/automations/graph.ts';
import { FakeClock } from './fake-clock.ts';

const SEC = 1000;
const MIN = 60_000;
const DAY_MIN = 60;

type Random = (below: number) => number;
const randomOf = (seed: number): Random => {
  let a = seed * 2654435761 >>> 0;
  return (below) => {
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) % below;
  };
};

const SENSORS = ['a/v', 'b/v', 'c/v'];
const KINDS = ['compare', 'and', 'or', 'not', 'timer', 'held', 'delay', 'debounce', 'throttle', 'math', 'aggregate', 'switch', 'set'];

const graphOf = (random: Random): Automation => {
  const nodes: Record<string, Record<string, unknown>> = {
    a: { type: 'device', endpoint: 'a/v' },
    b: { type: 'device', endpoint: 'b/v', ...(random(3) ? {} : { is: 1 }) },
    c: { type: 'device', endpoint: 'c/v' },
    p: { type: 'device', endpoint: 'p/v' },
    there: { type: 'online', device: 'phone' },
    clock: random(2) ? { type: 'clock', every: '7m' } : { type: 'clock', at: '06:20' },
    window: { type: 'between', from: '06:10', until: '06:35' },
    link: { type: 'link-in', name: 'news' },
  };
  const wait = () => `${[20, 60, 130, 300, 600][random(5)]}s`;
  const count = 2 + random(6);
  for (let i = 0; i < count; i++) {
    const type = KINDS[random(KINDS.length)];
    const before = Object.keys(nodes);
    const senders = new Set(Array.from({ length: 1 + random(3) }, () => before[before.length - 1 - random(Math.min(before.length, i ? 6 : 8))]));
    const id = `n${i}`;
    const [first] = senders;
    nodes[id] = {
      type,
      ...(type === 'compare' ? { above: 0 } : {}),
      ...(type === 'timer' ? { 'off-after': wait() } : {}),
      ...(['held', 'delay', 'debounce', 'throttle'].includes(type) ? { for: wait() } : {}),
      ...(type === 'math' ? { expression: `${first} == 1 ? 1 : 0` } : {}),
      ...(type === 'aggregate' ? { fn: ['max', 'any', 'all', 'count'][random(4)] } : {}),
      ...(type === 'switch' ? { cases: { yes: { is: 1 } } } : {}),
      ...(type === 'set' ? { value: random(2) } : {}),
      ...(['compare', 'and', 'or', 'not', 'timer', 'aggregate'].includes(type) && !random(6) ? { every: true } : {}),
    };
    for (const from of senders) {
      const node = nodes[from];
      const outputs = ['compare', 'and', 'or', 'not', 'timer', 'held', 'online', 'between'].includes(node.type as string)
        ? ['out', 'out', 'true', 'false']
        : node.type === 'switch'
        ? ['yes', 'else']
        : ['out'];
      const output = outputs[random(outputs.length)];
      const to = (node.to ??= {}) as Record<string, string[]>;
      (to[output] ??= []).push(id);
    }
  }
  for (const [id, node] of Object.entries(nodes)) {
    if (!id.startsWith('n') || (node.to && random(3))) continue;
    nodes[`${id}-act`] = { type: 'shell', run: id };
    const to = (node.to ??= {}) as Record<string, string[]>;
    const output = node.type === 'switch' ? 'yes' : 'out';
    (to[output] ??= []).push(`${id}-act`);
  }
  const { automation, problems } = readAutomation({ nodes });
  assertEquals(problems, []);
  return automation!;
};

type Said = { at: number } & ({ event: DeviceEvent } | { link: Value });

const dayOf = (random: Random, start: number): Said[] =>
  Array.from({ length: 5 + random(20) }, (): Said => {
    const at = start + 1 + random(DAY_MIN * MIN);
    const which = random(8);
    if (which === 0) return { at, event: { device: 'phone', online: random(2) === 1, at } };
    if (which === 1) return { at, event: { device: 'p', endpoint: 'v', value: 'single', event: true, at } };
    if (which === 2) return { at, link: random(2) };
    const [device, endpoint] = SENSORS[random(SENSORS.length)].split('/');
    return { at, event: { device, endpoint, value: random(2), at } };
  }).sort((a, b) => a.at - b.at);

type Stop = { from: number; until: number; killed: boolean; caughtUp: boolean };

/** Live through a day of `said` and `stops`; what was said during a stop is told after it, as the service does from its queue. */
const live = async (automation: Automation, said: Said[], stops: Stop[]) => {
  const clock = new FakeClock();
  const acts: { at: number; line: string }[] = [];
  const make = () =>
    new AutomationEngine('test', automation, {
      schedule: clock.schedule,
      now: () => clock.now,
      localTime: clock.localTime,
      act: () => Promise.resolve(),
      // An action is begun later in the same turn, so what sets it going is counted, as of when it does.
      trace: ({ node, value, outputs, skipped }) => {
        const { wires } = automation.nodes.get(node)!;
        if (!skipped && outputs?.some((output) => wires[output]?.includes(`${node}-act`))) acts.push({ at: clock.now, line: `${node} ${value}` });
      },
    });
  const end = clock.now + DAY_MIN * MIN;
  const values = new Map<string, { value: Value; at: number }>();
  const online = new Map<string, boolean>();
  let engine: AutomationEngine | undefined = make();
  engine.prime({ values, online });
  let kept: Kept | undefined;
  let missed: Said[] = [];
  const tell = (each: Said) => {
    if ('event' in each) engine!.handle(each.event);
    else engine!.link('news', { value: each.link, topic: 'news', at: each.at, hops: 0 });
  };
  const steps = [
    ...said.map((each) => ({
      at: each.at,
      step: () => {
        if ('event' in each) {
          const { device, endpoint, value, event, at } = each.event;
          if (endpoint === undefined) online.set(device, each.event.online!);
          else if (!event) values.set(`${device}/${endpoint}`, { value: value!, at });
        }
        if (engine) tell(each);
        else missed.push(each);
      },
    })),
    ...Array.from({ length: DAY_MIN }, (_, i) => ({ at: end - i * MIN, step: () => engine?.tick(clock.now) })),
    ...stops.flatMap(({ from, until, killed, caughtUp }) => [
      {
        at: from,
        step: () => {
          kept = JSON.parse(JSON.stringify(engine!.keeps()));
          // As one that was killed had written it, when nothing had changed since: a while before.
          if (killed && !kept!.heard.length) kept!.at = Math.max(kept!.at! - 5, ...Object.values(kept!.readings).map(({ at }) => at), kept!.ticked!);
          engine!.stop();
          engine = undefined;
        },
      },
      {
        at: until,
        step: () => {
          engine = make();
          engine.prime({ values, online }, { kept, maxLateMs: MIN });
          for (const each of missed) tell(each);
          missed = [];
          if (caughtUp) engine.caughtUp();
        },
      },
    ]),
  ].sort((a, b) => a.at - b.at);
  for (const { at, step } of steps) {
    clock.advance(at - clock.now);
    step();
    // deno-lint-ignore no-await-in-loop -- each step's actions are done before the next.
    await engine?.idle();
  }
  const { nodes, timers, readings, pressed }: Kept = JSON.parse(JSON.stringify(engine!.keeps()));
  const state = {
    readings,
    pressed,
    // What a line answered is known only of one that was run.
    nodes: Object.fromEntries(Object.entries(nodes).filter(([id]) => !id.endsWith('-act'))),
    timers: timers.sort((a, b) => a.order - b.order).map(({ order: _, ...timer }) => timer),
  };
  engine!.stop();
  return { acts, state };
};

const env = (name: string) => Deno.permissions.querySync({ name: 'env', variable: name }).state === 'granted' ? Deno.env.get(name) : undefined;

Deno.test('engine: stopped and started again, it is where one that never stopped is', async () => {
  const only = env('SEED');
  const seeds = only ? [Number(only)] : Array.from({ length: Number(env('SEEDS') ?? 1500) }, (_, i) => i + 1);
  for (const seed of seeds) {
    const random = randomOf(seed);
    const automation = graphOf(random);
    const start = new FakeClock().now;
    const said = dayOf(random, start);
    const from = start + 5 * MIN + random(30 * MIN) + 500;
    const long = random(2) === 1;
    const until = from + (long ? MIN + random(15 * MIN) : 1 + random(MIN - 2));
    const stops = [{ from, until, killed: random(4) === 0, caughtUp: true }];
    // Stopped again before all that waited was handed on.
    if (random(3) === 0) {
      stops[0].caughtUp = false;
      const again = until + 1 + random(3 * SEC);
      stops.push({ from: again, until: again + 1 + random(long ? MIN : Math.max(1, from + MIN - again - 2)), killed: false, caughtUp: true });
    }
    // deno-lint-ignore no-await-in-loop -- one at a time, for the first that differs to be the one told of.
    const [never, again] = [await live(automation, said, []), await live(automation, said, stops)];
    const what = `seed ${seed}, stopped ${stops.map((stop) => `${(stop.from - start) / MIN} to ${(stop.until - start) / MIN}`).join(' and ')} min`;
    assertEquals(again.state, never.state, what);
    const started = stops.at(-1)!.until;
    const lines = (acts: typeof never.acts, after: number) => acts.filter(({ at }) => at > after).map(({ line }) => line);
    // After a stop of under a minute nothing is left undone; after a longer one, what comes from then on is the same.
    if (started - from < MIN) assertEquals(lines(again.acts, 0), lines(never.acts, 0), what);
    else assertEquals(lines(again.acts, started), lines(never.acts, started), what);
  }
});

/** An engine on a fake clock, with what it did as `<minute>:<line>`; `next` is one that goes on from another's state after `down` minutes. */
const engineOf = (yaml: string, clock = new FakeClock(), start = clock.now, acts: string[] = []) => {
  const { automation, problems } = readAutomation(parse(yaml));
  assertEquals(problems, []);
  const engine = new AutomationEngine('test', automation!, {
    schedule: clock.schedule,
    now: () => clock.now,
    localTime: clock.localTime,
    act: () => Promise.resolve(),
    trace: ({ node, value, outputs, skipped }) => {
      const { wires } = automation!.nodes.get(node)!;
      const lines = (outputs ?? []).flatMap((output) => wires[output] ?? []).filter((to) => automation!.nodes.get(to)!.type === 'shell');
      if (!skipped) { for (const line of lines) acts.push(`${Math.round((clock.now - start) / SEC) / 60}:${line}${line === 'line' ? ` ${value}` : ''}`); }
    },
  });
  const says = (endpoint: string, value: Value, event?: true, at = clock.now) => {
    const [device, name] = endpoint.split('/');
    engine.handle({ device, endpoint: name, value, at, ...(event ? { event } : {}) });
  };
  type Values = Record<string, [Value, number]>;
  const seeds = (values: Values) => ({ values: new Map(Object.entries(values).map(([key, [value, minute]]) => [key, { value, at: start + minute * MIN }])) });
  const next = (changed: string, values: Values = {}, down = 0, told: [string, Value, number][] = []) => {
    const kept: Kept = JSON.parse(JSON.stringify(changed === yaml ? engine.keeps() : engine.handOver(readAutomation(parse(changed)).automation!)));
    engine.stop();
    clock.now += down * MIN;
    const run = engineOf(changed, clock, start, acts);
    run.engine.prime(seeds(values), { kept, maxLateMs: MIN });
    for (const [endpoint, value, minute] of told) run.says(endpoint, value, undefined, start + minute * MIN);
    run.engine.caughtUp();
    return run;
  };
  return { engine, clock, acts, says, seeds, next, wait: (minutes: number) => clock.advance(minutes * MIN) };
};

const lamp = (sensor: string, more = '') => `
nodes:
  motion: {type: device, endpoint: ${sensor}/motion, to: [linger]}
  linger: {type: timer, off-after: 5m, to: {true: [on], false: [off]}}
  on: {type: shell, run: on}
  off: {type: shell, run: off}
${more}`;

Deno.test('engine: what was due during a stop is done at the start when it is no more than a minute late', () => {
  for (const [down, acts] of [[1, ['0:on', '5:off']], [4.5, ['0:on', '5.5:off']], [6, ['0:on']]] as [number, string[]][]) {
    const run = engineOf(lamp('hall'));
    run.says('hall/motion', true);
    run.says('hall/motion', false);
    run.wait(1);
    const again = run.next(lamp('hall'), {}, down);
    again.wait(20);
    assertEquals(run.acts, acts, `stopped for ${down} min`);
    again.says('hall/motion', true);
    assertEquals(run.acts.at(-1), `${down + 21}:on`, 'the next motion switches it on');
  }
});

Deno.test('engine: a time of day that passed during a short stop is caught up, after a longer one it is not', () => {
  const yaml = 'nodes:\n  wake: {type: clock, at: "06:03", to: [line]}\n  line: {type: shell, run: x}\n';
  for (const [down, acts] of [[1.5, ['3.5:line 06:03']], [3, []]] as [number, string[]][]) {
    const run = engineOf(yaml);
    run.engine.prime({});
    run.wait(2);
    const again = run.next(yaml, {}, down);
    again.engine.tick(run.clock.now);
    again.wait(1);
    again.engine.tick(run.clock.now);
    assertEquals(run.acts, acts, `stopped for ${down} min`);
  }
});

Deno.test('engine: a reading that was lost as EiN was killed is heard at the next start', () => {
  const run = engineOf(lamp('hall'));
  run.says('hall/motion', true);
  run.wait(1);
  run.next(lamp('hall'), { 'hall/motion': [false, 1.1] }, 0.5).wait(20);
  assertEquals(run.acts, ['0:on', '6.1:off']);
});

Deno.test('engine: a message handed on again after a kill is heard once', () => {
  const yaml = 'nodes:\n  press: {type: device, endpoint: porch/button, to: [line]}\n  line: {type: shell, run: x}\n';
  const run = engineOf(yaml);
  run.says('porch/button', 'single', true);
  const again = run.next(yaml, {}, 0);
  assertEquals(run.acts, ['0:line single']);
  again.engine.prime({}, { kept: again.engine.keeps(), maxLateMs: MIN });
  again.says('porch/button', 'single', true);
  again.engine.caughtUp();
  assertEquals(run.acts, ['0:line single']);
});

Deno.test('engine: two automations that catch up together hear each other in turn, however long the stop was', () => {
  for (const down of [50 * SEC, 20 * MIN]) {
    const clock = new FakeClock();
    const acts: string[] = [];
    const engines: AutomationEngine[] = [];
    const make = (yaml: string) => {
      const automation = readAutomation(parse(yaml)).automation!;
      const engine = new AutomationEngine('test', automation, {
        schedule: clock.schedule,
        now: () => clock.now,
        localTime: clock.localTime,
        act: () => Promise.resolve(),
        link: (name, message, quiet) => engines.forEach((each) => each.link(name, message, quiet)),
        trace: ({ node, value, skipped }) => void (!skipped && node === 'both' && acts.push(String(value))),
      });
      engines.push(engine);
      return engine;
    };
    const from = make('nodes:\n  a: {type: device, endpoint: a/v, to: [later]}\n  later: {type: delay, for: 10s, to: [tell]}\n  tell: {type: link-out, name: news}\n');
    const to = make(
      'nodes:\n  news: {type: link-in, name: news, to: [both]}\n  b: {type: device, endpoint: b/v, to: [both]}\n  both: {type: and, to: [show]}\n  show: {type: debug}\n',
    );
    const at = clock.now;
    clock.now += down;
    // The link comes at 20 s, between b's true of 5 s and its false of 30 s.
    const kept: Kept = { at, nodes: {}, timers: [], readings: {}, pressed: {}, heard: [] };
    const waits = { node: 'later', due: at + 20 * SEC, order: 0, message: { value: true, topic: 'a/v', at: at + 10 * SEC, hops: 1 } };
    to.prime({}, { kept, maxLateMs: MIN });
    from.prime({}, { kept: { ...kept, timers: [waits] }, maxLateMs: MIN });
    to.handle({ device: 'b', endpoint: 'v', value: true, at: at + 5 * SEC });
    to.handle({ device: 'b', endpoint: 'v', value: false, at: at + 30 * SEC });
    AutomationEngine.catchUp(engines);
    // What is too old to act on is not traced, and is known all the same.
    assertEquals(acts, down < MIN ? ['false', 'true', 'false'] : []);
    to.handle({ device: 'b', endpoint: 'v', value: true, at: clock.now });
    assertEquals(to.status().both.value, true, `stopped for ${down / SEC} s`);
  }
});

Deno.test('engine: a change leaves what is told the same as before as it was', () => {
  const beside = '  door: {type: device, endpoint: door/open, to: [long]}\n  long: {type: held, for: 10m, to: [line]}\n  line: {type: shell, run: x}\n';
  const run = engineOf(lamp('hall', beside));
  run.says('hall/motion', true);
  run.says('door/open', true);
  run.wait(1);
  run.says('hall/motion', false);
  run.wait(2);
  run.next(lamp('hall', beside.replace('run: x', 'run: y').replace('10m', '12m'))).wait(30);
  assertEquals(run.acts, ['0:on', '6:off', '12:line true'], 'a wait given another time counts it from when it began');

  const sent = engineOf(lamp('hall', beside));
  sent.says('door/open', true);
  sent.wait(11);
  sent.next(lamp('hall', beside.replace('10m', '20m'))).wait(30);
  assertEquals(sent.acts, ['10:line true'], 'nor is anyone warned twice of the same open door');
});

Deno.test('engine: a timer that is told something else after a change goes off its whole time later, unless it is told true', () => {
  const lit = (minutes: number) => {
    const run = engineOf(lamp('hall'));
    run.says('hall/motion', true);
    run.says('hall/motion', false);
    run.wait(minutes);
    return run;
  };
  for (const values of [{}, { 'shed/motion': [false, -60] }, { 'shed/motion': [false, 1] }] as Record<string, [Value, number]>[]) {
    const run = lit(2);
    run.next(lamp('shed'), values).wait(30);
    assertEquals(run.acts, ['0:on', '7:off'], JSON.stringify(values));
  }
  const there = lit(2);
  const next = there.next(lamp('shed'), { 'shed/motion': [true, -60] });
  next.wait(30);
  assertEquals(there.acts, ['0:on'], 'someone is in the shed');
  next.says('shed/motion', false);
  next.wait(30);
  assertEquals(there.acts, ['0:on', '37:off']);

  const off = lit(10);
  off.next(lamp('shed'), { 'shed/motion': [false, 9] }).wait(30);
  assertEquals(off.acts, ['0:on', '5:off'], 'one that had gone off switches nothing off again');

  const both = (sensor: string) =>
    lamp('hall', `  other: {type: device, endpoint: ${sensor}/motion, to: [linger]}\n  bell: {type: device, endpoint: door/bell, to: [linger]}\n`);
  const dark = engineOf(both('shed'));
  dark.says('hall/motion', true);
  dark.says('door/bell', 'single', true);
  dark.wait(10);
  const pressed = dark.next(both('attic'));
  pressed.wait(5);
  pressed.says('door/bell', 'single', true);
  pressed.wait(30);
  assertEquals(dark.acts, ['0:on', '5:off', '15:on', '20:off'], 'one that is off is not on for what its sensors said before');

  const row = (sensor: string) => lamp(sensor).replace('to: [linger]', 'to: [first]') + '  first: {type: timer, off-after: 2m, to: [linger]}\n';
  const moved = engineOf(row('hall'));
  moved.says('hall/motion', true);
  moved.says('hall/motion', false);
  moved.wait(4);
  const inMotion = moved.next(row('shed'), { 'shed/motion': [true, 3] });
  inMotion.wait(30);
  assertEquals(moved.acts, ['0:on'], 'the first of two timers is on for the new sensor, and so keeps the lamp on');
  inMotion.says('shed/motion', false);
  inMotion.wait(30);
  assertEquals(moved.acts, ['0:on', '41:off']);

  const stopped = lit(2);
  stopped.next(lamp('shed'), { 'shed/motion': [true, 3] }, 2, [['shed/motion', true, 2.5], ['shed/motion', false, 3.5]]).wait(30);
  assertEquals(stopped.acts, ['0:on', '8.5:off'], 'what the new sensor said during a stop is heard');
});

Deno.test('engine: what a delay waits with is sent after a change before it, unless it is told something else', () => {
  const yaml = (sensor: string) =>
    `nodes:\n  motion: {type: device, endpoint: ${sensor}/motion, to: [wait]}\n  wait: {type: delay, for: 10m, to: [line]}\n  line: {type: shell, run: x}\n`;
  for (const [shed, acts] of [[false, ['10:line false']], [true, []]] as [boolean, string[]][]) {
    const run = engineOf(yaml('hall'));
    run.says('hall/motion', false);
    run.wait(2);
    run.next(yaml('shed'), { 'shed/motion': [shed, -60] }).wait(30);
    assertEquals(run.acts, acts, `the shed says ${shed}`);
  }
});

Deno.test('engine: a node that starts afresh from several answers once, from all of them', () => {
  const yaml = (second: string) => `
nodes:
  a: {type: device, endpoint: a/v, to: [both]}
  b: {type: device, endpoint: ${second}/v, to: [both]}
  both: {type: or, to: {false: [none]}}
  none: {type: delay, for: 10m, to: [line]}
  line: {type: shell, run: x}
`;
  const run = engineOf(yaml('b'));
  run.engine.prime(run.seeds({ 'a/v': [false, -2], 'b/v': [true, -1] }));
  run.next(yaml('c'), { 'a/v': [false, -2], 'c/v': [true, -1] }).wait(30);
  assertEquals(run.acts, []);
});

Deno.test('engine: what an older version kept is taken up: a lamp that was on goes off, and a warning is not sent twice', () => {
  const door = 'nodes:\n  door: {type: device, endpoint: door/open, to: [long]}\n  long: {type: held, for: 10m, to: [line]}\n  line: {type: shell, run: x}\n';
  for (const file of [[{ node: 'linger', due: 0 }], { deadlines: [{ node: 'linger', due: 0 }] }, { deadlines: [], sent: { linger: true } }]) {
    const run = engineOf(lamp('hall'));
    run.engine.prime(run.seeds({ 'hall/motion': [false, -3] }), { kept: keptBefore(file, run.engine.automation), maxLateMs: MIN });
    run.engine.caughtUp();
    run.wait(30);
    assertEquals(run.acts, ['5:off'], JSON.stringify(file));
  }
  const run = engineOf(door);
  run.engine.prime(run.seeds({ 'door/open': [true, -3] }), { kept: keptBefore({ sent: { long: true } }, run.engine.automation), maxLateMs: MIN });
  run.engine.caughtUp();
  run.wait(30);
  assertEquals(run.acts, []);
});

/** Engines one after another that do things to a lamp which says what it is, as it is after a short while; `slow` until `finish`. */
const house = (yaml: string, values: Record<string, Value> = {}) => {
  const clock = new FakeClock();
  const start = clock.now;
  const acts: string[] = [];
  const said = new Map(Object.entries(values).map(([key, value]) => [key, { value, at: start }]));
  const slow: (() => void)[] = [];
  let missed: DeviceEvent[] = [];
  let engine: AutomationEngine | undefined;
  let held = false;
  const says = (key: string, value: Value, more: Partial<DeviceEvent> = {}) => {
    const [device, endpoint] = key.split('/');
    const event = { device, endpoint, value, at: clock.now, ...more };
    if (!event.event) said.set(key, { value, at: event.at });
    if (engine) engine.handle(event);
    else missed.push(event);
  };
  const run = (text: string, kept?: Kept) => {
    engine = new AutomationEngine('test', readAutomation(parse(text)).automation!, {
      schedule: clock.schedule,
      now: () => clock.now,
      localTime: clock.localTime,
      mayAct: () => !held,
      act: async (_node, action) => {
        const line = action.kind === 'control' ? action.value : action.kind === 'shell' ? action.line : '';
        acts.push(`${(clock.now - start) / SEC}:${line}`);
        if (line === 'slow') await new Promise<void>((resolve) => slow.push(resolve));
        if (action.kind === 'control') says(action.endpoint, action.value);
      },
    });
    engine.prime({ values: new Map(said) }, { kept, maxLateMs: MIN });
    for (const event of missed) engine.handle(event);
    missed = [];
    engine.caughtUp();
  };
  run(yaml);
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve));
  return {
    acts,
    said,
    says,
    now: () => clock.now,
    status: () => engine!.status(),
    wait: async (seconds: number) => {
      await settle();
      for (let i = 0; i < seconds; i++) {
        clock.advance(SEC);
        // deno-lint-ignore no-await-in-loop -- what each second sets off is done before the next.
        await settle();
      }
    },
    /** Stop the engine; the next goes on with `changed`. */
    stop: (changed?: string) => {
      const kept: Kept = JSON.parse(JSON.stringify(changed ? engine!.handOver(readAutomation(parse(changed)).automation!) : engine!.keeps()));
      engine!.stop();
      engine = undefined;
      return () => {
        held = false;
        run(changed ?? yaml, kept);
      };
    },
    /** No action begins until the next engine. */
    hold: () => held = true,
    finish: () => slow.forEach((done) => done()),
  };
};

const switched = (more = '') => `
nodes:
  motion: {type: device, endpoint: hall/motion, to: [linger]}
  linger: {type: timer, off-after: 10s, to: {true: [on], false: [off]}}
  on: {type: control, endpoint: lamp/on, value: on}
  off: {type: control, endpoint: lamp/on, value: off}
${more}`;

Deno.test('engine: a lamp that is switched on and off again within one catching up ends up off, and one off and on, on', async () => {
  const run = house(switched(), { 'lamp/on': 'off' });
  await run.wait(5);
  const start = run.stop();
  await run.wait(5);
  run.says('hall/motion', true);
  await run.wait(2);
  run.says('hall/motion', false);
  await run.wait(23);
  start();
  await run.wait(60);
  assertEquals(run.said.get('lamp/on')?.value, 'off');

  const lit = house(switched(), { 'lamp/on': 'off' });
  lit.says('hall/motion', true);
  lit.says('hall/motion', false);
  await lit.wait(3);
  const again = lit.stop();
  await lit.wait(20);
  lit.says('hall/motion', true);
  await lit.wait(5);
  again();
  await lit.wait(60);
  assertEquals(lit.said.get('lamp/on')?.value, 'on');
});

Deno.test('engine: an action that waits for its turn as the engine stops is done by the next, over a change too', async () => {
  const yaml = (label: string) =>
    switched(`  bell: {type: device, endpoint: door/bell, to: [snap]}\n  snap: {type: shell, run: slow}\n  other: {type: button, value: ${label}}\n`);
  for (const changed of [undefined, yaml('b')]) {
    const run = house(yaml('a'), { 'lamp/on': 'off' });
    run.says('hall/motion', true);
    run.says('hall/motion', false);
    await run.wait(5);
    run.says('door/bell', 'single', { event: true });
    await run.wait(10);
    const start = run.stop(changed);
    run.finish();
    await run.wait(5);
    start();
    await run.wait(60);
    assertEquals(run.acts, ['0:on', '5:slow', '20:off']);
  }
  const stopping = house(yaml('a'), { 'lamp/on': 'off' });
  stopping.says('door/bell', 'single', { event: true });
  stopping.says('hall/motion', true);
  await stopping.wait(1);
  stopping.hold();
  stopping.finish();
  await stopping.wait(1);
  stopping.stop()();
  await stopping.wait(1);
  assertEquals(stopping.acts, ['0:slow', '2:on'], 'what may not begin as the service stops is left for the next');

  const late = house(yaml('a'), { 'lamp/on': 'off' });
  late.says('door/bell', 'single', { event: true });
  await late.wait(1);
  late.says('door/bell', 'single', { event: true });
  const start = late.stop();
  late.finish();
  await late.wait(90);
  start();
  await late.wait(5);
  assertEquals(late.acts, ['0:slow'], 'one too old to act on is not');
});

Deno.test('engine: a reading that is found out and then told is acted on once, and one of a clock that is ahead is not lost', async () => {
  const yaml = 'nodes:\n  motion: {type: device, endpoint: hall/motion, to: [line]}\n  line: {type: shell, run: x}\n';
  const run = house(yaml, { 'hall/motion': false });
  await run.wait(5);
  const start = run.stop();
  run.said.set('hall/motion', { value: true, at: run.now() });
  start();
  run.says('hall/motion', true);
  await run.wait(5);
  assertEquals(run.acts, ['5:x']);
  run.says('hall/motion', true);
  await run.wait(1);
  assertEquals(run.acts, ['5:x', '10:x'], 'said again later, it is news');

  const again = run.stop();
  run.says('hall/motion', false, { at: run.now() + 3 * SEC });
  again();
  await run.wait(5);
  assertEquals(run.acts, ['5:x', '10:x', '11:x']);
});

Deno.test('engine: after a change before it a throttle does not repeat what it sent, and a delay still sends a press it waits with', async () => {
  const mail = (sum: string) => `
nodes:
  warm: {type: device, endpoint: attic/warm, to: [sum]}
  sum: {type: math, expression: "${sum}", to: [seldom]}
  seldom: {type: throttle, for: 10m, to: [line]}
  line: {type: shell, run: x}
`;
  const run = house(mail('warm * 1'));
  run.says('attic/warm', 21);
  await run.wait(120);
  run.stop(mail('warm + 0'))();
  await run.wait(900);
  assertEquals(run.acts, ['0:x']);

  const press = (sensor: string) => `
nodes:
  bell: {type: device, endpoint: door/bell, to: [later]}
  other: {type: device, endpoint: ${sensor}/motion, to: [later]}
  later: {type: delay, for: 5m, to: [line]}
  line: {type: shell, run: x}
`;
  const bell = house(press('hall'), { 'shed/motion': false });
  await bell.wait(400);
  bell.says('door/bell', 'single', { event: true });
  bell.stop(press('shed'))();
  await bell.wait(600);
  assertEquals(bell.acts, ['700:x']);
});

Deno.test('engine: what an older version waited for is done: a warning, and what a delay sends for a press unless that is long past', () => {
  const door = 'nodes:\n  door: {type: device, endpoint: door/open, to: [long]}\n  long: {type: held, for: 10m, to: [line]}\n  line: {type: shell, run: x}\n';
  const held = engineOf(door);
  const file = { deadlines: [{ node: 'long', due: held.clock.now + 7 * MIN }], sent: { long: false } };
  held.engine.prime(held.seeds({ 'door/open': [true, -3] }), { kept: keptBefore(file, held.engine.automation), maxLateMs: MIN });
  held.engine.caughtUp();
  held.wait(30);
  assertEquals(held.acts, ['7:line true']);

  const later = 'nodes:\n  bell: {type: device, endpoint: door/bell, to: [wait]}\n  wait: {type: delay, for: 30m, to: [line]}\n  line: {type: shell, run: x}\n';
  for (const [due, acts] of [[25, ['25:line single']], [-0.5, ['0:line single']], [-5, []]] as [number, string[]][]) {
    const run = engineOf(later);
    const at = run.clock.now + due * MIN;
    const old = { deadlines: [{ node: 'wait', due: at, value: 'single', topic: 'door/bell', at: at - 30 * MIN, event: true }], sent: {} };
    run.engine.prime({}, { kept: keptBefore(old, run.engine.automation), maxLateMs: MIN });
    run.engine.caughtUp();
    run.wait(60);
    assertEquals(run.acts, acts, `due after ${due} min`);
  }
});

Deno.test('engine: whatever is changed, what is told the same is as if nothing was, and each timer that was on goes off or is told true', async () => {
  for (let seed = 1; seed <= Number(env('SEEDS') ?? 500); seed++) {
    const random = randomOf(seed + 1_000_000);
    const was = graphOf(random);
    const next = graphOf(random);
    const clock = new FakeClock();
    const make = (automation: Automation) =>
      new AutomationEngine('test', automation, { schedule: clock.schedule, now: () => clock.now, localTime: clock.localTime, act: () => Promise.resolve() });
    const first = make(was);
    first.prime({});
    for (const each of dayOf(random, clock.now).filter((said) => 'event' in said)) {
      for (let minute = (Math.floor(clock.now / MIN) + 1) * MIN; minute <= each.at; minute += MIN) {
        clock.advance(minute - clock.now);
        first.tick(minute);
      }
      clock.advance(each.at - clock.now);
      if ('event' in each) first.handle(each.event);
    }
    const kept: Kept = JSON.parse(JSON.stringify(first.keeps()));
    first.stop();
    const same = make(was);
    same.prime({}, { kept: handedOver(kept, was, was) });
    same.caughtUp();
    assertEquals(JSON.parse(JSON.stringify(same.keeps())), kept, `seed ${seed}: nothing changed`);
    same.stop();
    const changed = make(next);
    changed.prime({}, { kept: handedOver(kept, was, next) });
    changed.caughtUp();
    const { nodes, timers } = changed.keeps();
    for (const { id, type } of next.nodes.values()) {
      if (type !== 'timer' || was.nodes.get(id)?.type !== 'timer' || kept.nodes[id].last !== true) continue;
      const waits = timers.some(({ node }) => node === id);
      const toldTrue = next.senders.get(id)?.some((from) => Object.values(nodes[from].byOutput ?? {}).some(({ value }) => value !== 0 && value !== false));
      assertEquals(nodes[id].last, true, `seed ${seed}: ${id}`);
      assert(waits || toldTrue, `seed ${seed}: ${id} stays on`);
    }
    changed.stop();
    // deno-lint-ignore no-await-in-loop -- one after the other, on a clock each.
    await changed.idle();
  }
});

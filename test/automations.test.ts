/**
 * Automations without a broker, a shell or a clock: what a graph says and what is refused with a
 * reason, how values and expressions are read, where unplaced nodes go, and what the engine does
 * with readings, presses and time on a fake clock.
 */

import { assert, assertEquals, assertThrows } from '@std/assert';
import { parse } from '@std/yaml';
import type { AutomationValue as Value } from '../lib/api.ts';
import { type Action, AutomationEngine, eventMatches, handedOver, type LocalTime, type LogEntry, readsOf } from '../lib/automations/engine.ts';
import { canonicalSpec, fingerprint, readAutomation, toldOtherwise } from '../lib/automations/graph.ts';
import { placeNodes } from '../lib/automations/layout.ts';
import { sunEvent } from '../lib/automations/sun.ts';
import { evaluate, NoValueYet, parseExpression } from '../lib/automations/math.ts';
import { aggregate, same, truthy } from '../lib/automations/values.ts';

/** Timers that run when the test moves the clock, in the order they are due. */
class FakeClock {
  now = Date.UTC(2026, 10, 9, 6, 0); // a Monday, 06:00 in UTC, the time zone the tests read in
  private timers: { at: number; fn: () => void; order: number }[] = [];
  private order = 0;

  schedule = (fn: () => void, ms: number): () => void => {
    const timer = { at: this.now + ms, fn, order: this.order++ };
    this.timers.push(timer);
    return () => this.timers = this.timers.filter((each) => each !== timer);
  };

  localTime = (ms: number): LocalTime => {
    const date = new Date(ms);
    return { day: date.toISOString().slice(0, 10), minute: date.getUTCHours() * 60 + date.getUTCMinutes(), weekday: (date.getUTCDay() + 6) % 7 };
  };

  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      const next = this.timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!next) break;
      this.timers = this.timers.filter((timer) => timer !== next);
      this.now = Math.max(this.now, next.at);
      next.fn();
    }
    this.now = until;
  }
}

const SEC = 1000;
const MIN = 60_000;

const automationOf = (yaml: string) => {
  const { automation, problems } = readAutomation(parse(yaml));
  assertEquals(problems, []);
  return automation!;
};

const problemsOf = (yaml: string) => readAutomation(parse(yaml)).problems;

/** An engine on a fake clock, its actions kept as `<value> > <endpoint>`, the shell line, or `scripts/<name>`. */
const engineOf = (yaml: string, options: { clock?: FakeClock; shell?: (line: string, env: Record<string, string>) => string } = {}) => {
  const clock = options.clock ?? new FakeClock();
  const acts: string[] = [];
  const logs: LogEntry[] = [];
  const links: { name: string; value: Value }[] = [];
  const engine = new AutomationEngine('test', automationOf(yaml), {
    schedule: clock.schedule,
    now: () => clock.now,
    localTime: clock.localTime,
    act: (_node: string, action: Action) => {
      if (action.kind === 'control') {
        acts.push(`${action.value} > ${action.endpoint}`);
        return Promise.resolve();
      }
      if (action.kind === 'event') {
        acts.push(`${action.type} about ${action.subject} ${JSON.stringify(action.data)}`);
        return Promise.resolve();
      }
      const line = action.kind === 'script' ? `scripts/${action.script}` : action.line;
      acts.push(line);
      return Promise.resolve(options.shell?.(line, action.env) ?? '');
    },
    link: (name, message) => links.push({ name, value: message.value }),
    log: (entry) => logs.push(entry),
  });
  const reading = (endpoint: string, value: Value, extra: { at?: number; event?: boolean; quiet?: boolean } = {}) => {
    const [device, name] = endpoint.split('/');
    engine.handle({ device, endpoint: name, value, at: extra.at ?? clock.now, ...(extra.event ? { event: true } : {}) }, { quiet: extra.quiet });
  };
  return { engine, clock, acts, logs, links, reading };
};

const MOTION_LIGHT = `
description: Hall light on motion when dark; off 5 min after motion ends
nodes:
  motion: {type: device, endpoint: hall-sensor/motion, to: [linger]}
  linger: {type: timer, off-after: 5m, to: {true: [dark-and-moving], false: [lamp-off]}}
  lux: {type: device, endpoint: hall-sensor/illuminance, to: [dark]}
  dark: {type: compare, below: 30, to: [dark-and-moving]}
  dark-and-moving: {type: and, to: {true: [lamp-on]}}
  lamp-on: {type: control, endpoint: hall-lamp/switch-0, value: on}
  lamp-off: {type: control, endpoint: hall-lamp/switch-0, value: off}
`;

const HEATER = `
description: Keep it between 19 and 21 °C while someone is home
nodes:
  temperature: {type: device, endpoint: indoor/temperature, to: [cold, warm]}
  cold: {type: compare, below: 19, to: [cold-a-while]}
  cold-a-while: {type: held, for: 10m, to: [heat]}
  away: {type: device, endpoint: indoor/away, to: [home]}
  home: {type: not, to: [heat]}
  heat: {type: and, to: {true: [heater-on]}}
  warm: {type: compare, above: 21, to: [warm-a-while]}
  warm-a-while: {type: held, for: 5m, to: {true: [heater-off]}}
  heater-on: {type: control, endpoint: hall-heater/switch-0, value: on}
  heater-off: {type: control, endpoint: hall-heater/switch-0, value: off}
`;

const PORCH = `
description: The porch button toggles the hall lamp and notes each press
nodes:
  press: {type: device, endpoint: porch-button/input-0, is: single, to: [toggle, note]}
  try-it: {type: button, label: Press now, to: [toggle]}
  toggle: {type: control, endpoint: hall-lamp/switch-0, value: toggle}
  note: {type: shell, run: 'echo "porch $VALUE" >> ~/porch.log', to: [show]}
  show: {type: debug}
`;

Deno.test('graphs: the examples are read, with their wires and senders', () => {
  for (const yaml of [MOTION_LIGHT, HEATER, PORCH]) automationOf(yaml);
  const automation = automationOf(MOTION_LIGHT);
  assertEquals(automation.nodes.get('linger')!.wires, { true: ['dark-and-moving'], false: ['lamp-off'] });
  assertEquals(automation.nodes.get('linger')!.config['off-after'], 5 * MIN);
  assertEquals(automation.senders.get('dark-and-moving'), ['linger', 'dark']);
  assertEquals(automation.enabled, true);
  assertEquals(automationOf('enabled: false\nnodes: {}').enabled, false);
  const clock = automationOf('nodes: {wake: {type: clock, at: "6:30", days: weekdays}, sat: {type: clock, at: "08:00", days: [sat, Sunday]}}');
  assertEquals([clock.nodes.get('wake')!.config.at, clock.nodes.get('wake')!.config.days], [390, [0, 1, 2, 3, 4]]);
  assertEquals(clock.nodes.get('sat')!.config.days, [5, 6]);
  const sun = automationOf(`
nodes:
  dusk: {type: clock, at: sunset-30m, location: '59.33, 18.07'}
  dark: {type: between, from: dusk, until: 'Sunrise + 1h', location: [-33.9, 18.4]}`);
  assertEquals([sun.nodes.get('dusk')!.config.at, sun.nodes.get('dusk')!.config.location], [{ sun: 'sunset', offset: -30 * MIN }, [59.33, 18.07]]);
  assertEquals([sun.nodes.get('dark')!.config.from, sun.nodes.get('dark')!.config.until], [{ sun: 'dusk', offset: 0 }, { sun: 'sunrise', offset: 60 * MIN }]);
  assertEquals(sun.nodes.get('dark')!.config.location, [-33.9, 18.4]);
});

Deno.test('graphs: what is wrong is said, with the node it is in', () => {
  const cases: [string, string, string?][] = [
    ['nodes: {a: {type: sensor}}', 'is no kind of node', 'a'],
    ['nodes: {a: {type: device}}', 'endpoint is needed', 'a'],
    ['nodes: {a: {type: device, endpoint: hall}}', '<device>/<endpoint>', 'a'],
    ['nodes: {a: {type: device, endpoint: a/b, above: 3}}', 'above: a device node does not read this', 'a'],
    ['nodes: {a: {type: delay, for: soon}}', 'a duration', 'a'],
    ['nodes: {a: {type: compare}}', 'is, not, above or below', 'a'],
    ['nodes: {a: {type: compare, above: warm}}', 'takes a number', 'a'],
    ['nodes: {a: {type: clock, at: "25:00"}}', 'time of day', 'a'],
    ['nodes: {a: {type: clock, at: "07:00", every: 1h}}', 'at or every, one of them', 'a'],
    ['nodes: {a: {type: clock, every: 10s}}', 'a minute or more', 'a'],
    ['nodes: {a: {type: clock, at: "07:00", days: [someday]}}', 'mon, tue or weekdays', 'a'],
    ['nodes: {a: {type: clock, at: sunset}}', 'at follows the sun, so it needs a location', 'a'],
    ['nodes: {a: {type: between, from: "22:00", until: dawn}}', 'until follows the sun, so it needs a location', 'a'],
    ['nodes: {a: {type: clock, at: sunset-soon, location: "1, 2"}}', 'an offset under a day', 'a'],
    ['nodes: {a: {type: clock, at: noon, location: "1, 2"}}', 'or sunrise, sunset, dawn or dusk', 'a'],
    ['nodes: {a: {type: clock, at: sunset, location: "95, 2"}}', 'a latitude and a longitude', 'a'],
    ['nodes: {a: {type: clock, at: sunset, location: "59.3"}}', 'a latitude and a longitude', 'a'],
    ['nodes: {a: {type: aggregate, fn: median}}', 'one of avg', 'a'],
    ['nodes: {a: {type: device, endpoint: a/b, to: [b]}}', 'names b, which is no node', 'a'],
    ['nodes: {a: {type: not, to: [b]}, b: {type: clock, every: 1h}}', 'nothing is wired into', 'a'],
    ['nodes: {a: {type: device, endpoint: a/b, to: {true: [b]}}, b: {type: debug}}', 'no output true', 'a'],
    ['nodes: {a: {type: not, to: [a]}}', 'wired into itself', 'a'],
    ['nodes: {a: {type: not, to: [b]}, b: {type: not, to: [a]}}', 'round in a circle: a → b → a', 'a'],
    ['nodes: {a: {type: math, expression: "value + other"}}', 'reads other', 'a'],
    ['nodes: {a: {type: math, expression: "value +"}}', 'expected a value', 'a'],
    ['nodes: {a: {type: switch, cases: {else: {is: 1}}}}', 'not else', 'a'],
    ['nodes: {a: {type: link-out, name: x, to: [b]}, b: {type: debug}}', 'sends on nothing', 'a'],
    ['nodes: {"a b": {type: debug}}', 'letters, digits', 'a b'],
    ['nodes: {a: {type: event-in}}', 'event is needed', 'a'],
    ['nodes: {a: {type: event-in, event: "media..done"}}', 'event takes an event such as pipeline.instance.completed', 'a'],
    ['nodes: {a: {type: event-in, event: a.b, under: Photos}}', "under takes a folder's whole path", 'a'],
    ['nodes: {a: {type: event-in, event: a.b, with: pipeline}}', 'with takes key=value pairs', 'a'],
    ['nodes: {a: {type: event-out, event: "automation.*"}}', 'event takes an event such as automation.porch.arrived', 'a'],
    ['nodes: {a: {type: debug, pos: [1]}}', 'pos takes [x, y]', 'a'],
    ['nodes: {a: {type: script}}', 'script is needed', 'a'],
    ['nodes: {a: {type: script, script: ../check.sh}}', "the name of one of the automation's scripts", 'a'],
    ['nodes: {a: {type: script, script: check.sh, outputs: [heat, out]}}', 'names out', 'a'],
    ['nodes: {a: {type: shell, run: x, outputs: ["a b"]}}', 'outputs takes names', 'a'],
    ['nodes: {a: {type: script, script: check.sh, to: {heat: [b]}}, b: {type: debug}}', 'no output heat', 'a'],
    ['nodes: {PATH: {type: button, to: [a]}, a: {type: script, script: check.sh}}', '$PATH would be the environment', 'a'],
    ['nodes: {1st: {type: button, to: [a]}, a: {type: shell, run: x}}', "$1st is no variable's name", 'a'],
    ['when: {event: a/b}\nnodes: {}', 'when: an automation has description, enabled and nodes'],
    ['description: x', 'nodes takes the nodes by id'],
  ];
  for (const [yaml, message, node] of cases) {
    const problems = problemsOf(yaml);
    assert(problems.some((problem) => problem.message.includes(message) && problem.node === node), `${yaml}: ${JSON.stringify(problems)}`);
  }
  assertEquals(problemsOf('nodes: {a: {type: sensor}, b: {type: delay}}').length, 2);
});

Deno.test('graphs: written back in order, with positions that leave the fingerprint alone', () => {
  const spec = {
    nodes: {
      lamp: { pos: [10.4, 20.6] as [number, number], value: 'on', endpoint: 'hall-lamp/switch-0', type: 'control', label: 'Lamp', to: { out: [] } },
      motion: { to: { out: ['lamp'] }, type: 'device', endpoint: 'hall-sensor/motion' },
      check: { type: 'compare', below: 30, to: { true: ['lamp'], false: [] } },
    },
  };
  const written = canonicalSpec(spec);
  assertEquals(Object.keys(written.nodes.lamp), ['type', 'label', 'endpoint', 'value', 'pos']);
  assertEquals(written.nodes.lamp.pos, [10, 21]);
  assertEquals(written.nodes.motion.to, ['lamp']);
  assertEquals(written.nodes.check.to, { true: ['lamp'] });
  const moved = { nodes: { ...spec.nodes, lamp: { ...spec.nodes.lamp, pos: [300, 300] as [number, number], label: 'The lamp' } } };
  assertEquals(fingerprint(moved), fingerprint(spec));
  const changed = { nodes: { ...spec.nodes, lamp: { ...spec.nodes.lamp, value: 'off' } } };
  assert(fingerprint(changed) !== fingerprint(spec));
});

Deno.test('values: true and false, the same value, aggregates', () => {
  assertEquals([true, 1, 'on', 'ON', 'open', 'single', '2'].map(truthy), [true, true, true, true, true, true, true]);
  assertEquals([false, 0, 'off', 'false', 'closed', '', '0', null].map(truthy), [false, false, false, false, false, false, false, false]);
  assertEquals([same(true, 'on'), same('off', false), same(21, '21'), same('21.0', 21), same('a', 'b'), same(null, null)], [true, true, true, true, false, true]);
  assertEquals(aggregate('avg', [20, '21.5', 'x']), 20.75);
  assertEquals([aggregate('min', [3, 1, 2]), aggregate('max', [3, 1, 2]), aggregate('sum', [0.1, 0.2])], [1, 3, 0.3]);
  assertEquals([aggregate('count', [true, 'off', 'on']), aggregate('any', [false, 'on']), aggregate('all', [true, 'off'])], [2, true, false]);
  assertEquals([aggregate('last', [1, 2]), aggregate('avg', ['x']), aggregate('avg', [])], [2, undefined, undefined]);
});

Deno.test('expressions: arithmetic, comparisons, text, functions, and what is refused', () => {
  const run = (text: string, names: Record<string, Value | undefined> = {}) => evaluate(parseExpression(text), names);
  assertEquals(run('value * 1.8 + 32', { value: 20 }), 68);
  assertEquals(run('round(value, 1)', { value: 21.456 }), 21.5);
  assertEquals(run('2 + 3 * 4 - (1 + 1)'), 12);
  assertEquals(run('outdoor - indoor', { outdoor: 3, indoor: '21.5' }), -18.5);
  assertEquals(run("value > 25 ? 'warm' : 'cool'", { value: 26 }), 'warm');
  assertEquals(run('value == on and not (other != 3)', { value: true, other: 3 }), true);
  assertEquals(run('"temp " + value + " °C"', { value: 21 }), 'temp 21 °C');
  assertEquals(run('clamp(value, 5, 30) + max(1, 2) + min(1, 2) + abs(-1) + floor(1.7) + ceil(1.2)', { value: 40 }), 37);
  assertEquals(run('avg(1, 2, 3) + sum(1, 2) % 2'), 3);
  assertEquals(run('-value', { value: 2 }), -2);
  assertThrows(() => run('other', { value: 1 }), Error, 'not a name');
  assertThrows(() => run('other', { other: undefined }), NoValueYet);
  assertThrows(() => run('1 / 0'), Error, 'division by zero');
  assertThrows(() => run("'a' * 2"), Error, 'takes a number');
  assertThrows(() => parseExpression('median(1)'), Error, 'no function');
  assertThrows(() => parseExpression('round()'), Error, 'takes 1 or more');
  assertThrows(() => parseExpression('1 2'), Error, 'not understood');
  assertThrows(() => parseExpression("'open"), Error, 'not closed');
  assertThrows(() => parseExpression(''), Error, 'empty');
});

Deno.test('layout: columns as messages flow, rows near their senders, placed nodes kept', () => {
  const placed = placeNodes([
    { id: 'motion', targets: ['timer'] },
    { id: 'lux', targets: ['dark'] },
    { id: 'timer', targets: ['both'] },
    { id: 'dark', targets: ['both'] },
    { id: 'both', targets: ['lamp'] },
    { id: 'lamp', targets: [] },
  ]);
  assertEquals(placed.get('motion'), [0, 0]);
  assertEquals(placed.get('lux'), [0, 110]);
  assertEquals(placed.get('timer'), [240, 0]);
  assertEquals(placed.get('dark'), [240, 110]);
  assertEquals(placed.get('both'), [480, 0]);
  assertEquals(placed.get('lamp'), [720, 0]);
  const some = placeNodes([{ id: 'a', pos: [0, 300], targets: ['b'] }, { id: 'b', targets: [] }]);
  assertEquals([some.has('a'), some.get('b')], [false, [240, 465]]);
});

Deno.test('engine: the motion light goes on when dark and off five minutes after the motion', async () => {
  const { engine, clock, acts, reading } = engineOf(MOTION_LIGHT);
  engine.prime({ values: new Map([['hall-sensor/illuminance', { value: 10, at: clock.now }], ['hall-lamp/switch-0', { value: 'off', at: clock.now }]]) });
  reading('hall-sensor/motion', true);
  await engine.idle();
  assertEquals(acts, ['on > hall-lamp/switch-0']);
  reading('hall-lamp/switch-0', 'on');

  reading('hall-sensor/motion', false);
  clock.advance(4 * MIN);
  reading('hall-sensor/motion', true);
  reading('hall-sensor/motion', false);
  clock.advance(4 * MIN);
  await engine.idle();
  assertEquals(acts.length, 1, 'motion again holds the light on');
  assert(engine.status().linger.due);
  clock.advance(MIN);
  await engine.idle();
  assertEquals(acts, ['on > hall-lamp/switch-0', 'off > hall-lamp/switch-0']);

  reading('hall-sensor/illuminance', 200);
  reading('hall-sensor/motion', true);
  await engine.idle();
  assertEquals(acts.length, 2, 'not when it is light');
});

Deno.test('engine: the heater goes on once it has been cold a while, only when someone is home', async () => {
  const { engine, clock, acts, reading } = engineOf(HEATER);
  engine.prime({ values: new Map([['indoor/away', { value: false, at: clock.now }], ['indoor/temperature', { value: 20, at: clock.now }]]) });
  reading('indoor/temperature', 18.5);
  clock.advance(5 * MIN);
  reading('indoor/temperature', 18);
  clock.advance(5 * MIN);
  await engine.idle();
  assertEquals(acts, ['on > hall-heater/switch-0']);

  reading('indoor/temperature', 21.5);
  clock.advance(4 * MIN);
  reading('indoor/temperature', 20.5);
  clock.advance(5 * MIN);
  await engine.idle();
  assertEquals(acts.length, 1, 'warm for four minutes is not five');
  reading('indoor/temperature', 21.5);
  clock.advance(5 * MIN);
  await engine.idle();
  assertEquals(acts, ['on > hall-heater/switch-0', 'off > hall-heater/switch-0']);

  reading('indoor/away', true);
  reading('indoor/temperature', 17);
  clock.advance(20 * MIN);
  await engine.idle();
  assertEquals(acts.length, 2, 'not while away');
});

Deno.test('engine: a press toggles, runs a line with its value, and is written to the log', async () => {
  const { engine, acts, logs, reading } = engineOf(PORCH, { shell: (_line, env) => `noted ${env.VALUE}` });
  reading('porch-button/input-0', 'single', { event: true });
  reading('porch-button/input-0', 'long', { event: true });
  await engine.idle();
  assertEquals(acts, ['toggle > hall-lamp/switch-0', 'echo "porch $VALUE" >> ~/porch.log']);
  assertEquals(logs.filter((log) => log.kind === 'debug').map((log) => log.value), ['noted single']);
  engine.press('try-it');
  engine.press('try-it');
  await engine.idle();
  assertEquals(acts.filter((act) => act.startsWith('toggle')).length, 3, 'a toggle is written every time');
  assertThrows(() => engine.press('toggle'), Error, 'no button toggle');
});

Deno.test('engine: a script is given what is wired in, and its name=value lines go on the outputs it names', async () => {
  const yaml = `
nodes:
  indoor: {type: device, endpoint: hall/temperature, to: [check]}
  set-point: {type: device, endpoint: hall/setpoint, to: [check]}
  check: {type: script, script: check.sh, outputs: [heat, note], to: {heat: [heater], note: [show], out: [rest]}}
  heater: {type: control, endpoint: boiler/switch-0}
  show: {type: debug}
  rest: {type: debug}
`;
  const automation = automationOf(yaml);
  assertEquals(automation.nodes.get('check')!.outputs, ['heat', 'note', 'out']);
  assertEquals(readsOf(automation).scripts, ['check.sh']);
  const given: Record<string, string>[] = [];
  const { engine, acts, logs, reading } = engineOf(yaml, {
    shell: (_line, env) => {
      given.push(env);
      return Number(env.indoor) < Number(env.set_point) ? 'heat=on\nnote=cold, at 18\nchecked' : 'heat=off\n';
    },
  });
  reading('hall/setpoint', 21);
  await engine.idle();
  reading('hall/temperature', 18);
  await engine.idle();
  assertEquals(given.map((env) => [env.VALUE, env.TOPIC, env.indoor, env.set_point]), [['21', 'hall/setpoint', undefined, '21'], ['18', 'hall/temperature', '18', '21']]);
  assertEquals(acts, ['scripts/check.sh', 'off > boiler/switch-0', 'scripts/check.sh', 'on > boiler/switch-0']);
  assertEquals(logs.filter((log) => log.kind === 'debug').map((log) => [log.node, log.value]), [['rest', null], ['show', 'cold, at 18'], ['rest', 'checked']]);
});

Deno.test('engine: a shell line with outputs sends its lines on them, and all it printed on out without', async () => {
  const outputs = `nodes: {go: {type: button, to: [run]}, run: {type: shell, run: x, outputs: [count], to: {count: [a], out: [b]}}, a: {type: debug}, b: {type: debug}}`;
  const one = engineOf(outputs, { shell: () => 'count=3\ncount=4\n' });
  one.engine.press('go');
  await one.engine.idle();
  assertEquals(one.logs.filter((log) => log.kind === 'debug').map((log) => [log.node, log.value]), [['a', 3], ['a', 4], ['b', null]]);
  const plain = engineOf(`nodes: {go: {type: button, to: [run]}, run: {type: shell, run: x, to: [b]}, b: {type: debug}}`, { shell: () => 'count=3\n' });
  plain.engine.press('go');
  await plain.engine.idle();
  assertEquals(plain.logs.filter((log) => log.kind === 'debug').map((log) => log.value), ['count=3']);
});

Deno.test('engine: switch, math over senders, aggregate, set', async () => {
  const { engine, logs, reading } = engineOf(`
nodes:
  hall: {type: device, endpoint: hall/temperature, to: [avg, diff]}
  kitchen: {type: device, endpoint: kitchen/temperature, to: [avg, diff]}
  avg: {type: aggregate, fn: avg, to: [band]}
  diff: {type: math, expression: "round(hall - kitchen, 1)", to: [diff-log]}
  diff-log: {type: debug}
  band: {type: switch, cases: {cold: {below: 18}, warm: {above: 23}}, to: {cold: [say-cold], warm: [say-warm], else: [say-ok]}}
  say-cold: {type: set, value: "cold at \${value}", to: [said]}
  say-warm: {type: set, value: warm, to: [said]}
  say-ok: {type: set, value: ok, to: [said]}
  said: {type: debug}
`);
  const said = () => logs.filter((log) => log.node === 'said').map((log) => log.value);
  reading('hall/temperature', 17);
  assertEquals(engine.status().diff.problem, 'waits for kitchen');
  reading('kitchen/temperature', 16);
  reading('kitchen/temperature', 30);
  reading('kitchen/temperature', 30);
  await engine.idle();
  assertEquals(said(), ['cold at 17', 'cold at 16.5', 'warm']);
  assertEquals(logs.filter((log) => log.node === 'diff-log').map((log) => log.value), [1, -13, -13]);
  assertEquals(engine.status().avg.value, 23.5);
});

Deno.test('engine: delay, debounce and throttle', () => {
  const { engine, clock, logs, reading } = engineOf(`
nodes:
  in: {type: device, endpoint: a/b, to: [later, settled, sparse]}
  later: {type: delay, for: 1m, to: [d1]}
  settled: {type: debounce, for: 1m, to: [d2]}
  sparse: {type: throttle, for: 1m, to: [d3]}
  d1: {type: debug}
  d2: {type: debug}
  d3: {type: debug}
`);
  const seen = (node: string) => logs.filter((log) => log.node === node).map((log) => log.value);
  reading('a/b', 1);
  clock.advance(20_000);
  reading('a/b', 2);
  clock.advance(20_000);
  reading('a/b', 3);
  assertEquals([seen('d1'), seen('d2'), seen('d3')], [[], [], [1]]);
  clock.advance(30_000);
  assertEquals(seen('d1'), [1]);
  assertEquals(seen('d3'), [1, 3], 'the newest at the end of the minute');
  clock.advance(60_000);
  assertEquals([seen('d1'), seen('d2')], [[1, 2, 3], [3]]);
  assertEquals(engine.pending(), []);
});

Deno.test('engine: a clock at a time on its days, every so often, and a window', () => {
  const { engine, clock, logs } = engineOf(`
nodes:
  wake: {type: clock, at: "06:30", days: weekdays, to: [w]}
  weekend: {type: clock, at: "06:30", days: weekends, to: [we]}
  often: {type: clock, every: 15m, to: [o]}
  night: {type: between, from: "22:00", until: "06:15", to: [n]}
  w: {type: debug}
  we: {type: debug}
  o: {type: debug}
  n: {type: debug}
`); // a Monday, 06:00
  engine.prime({});
  assertEquals(engine.status().night.value, true);
  const seen = (node: string) => logs.filter((log) => log.node === node).map((log) => log.value);
  for (let i = 0; i < 450; i++) {
    clock.advance(10_000);
    engine.tick(clock.now);
  }
  assertEquals(seen('w'), ['06:30']);
  assertEquals(seen('we'), []);
  assertEquals(seen('o'), ['06:15', '06:30', '06:45', '07:00', '07:15']);
  assertEquals(seen('n'), [false], 'out of the window at 06:15');
});

Deno.test('sun: sunrise, sunset, dawn and dusk where they come, and where the sun stays up or down', () => {
  const minute = (ms: number | string) => typeof ms === 'number' ? new Date(ms).toISOString().slice(11, 16) : ms;
  const noon = Date.UTC(2026, 10, 10, 11);
  // Latitude 59.33° N, 18.07° E on 10 November, in UTC: sunrise 06:30, sunset 14:36, an hour behind the clock there.
  assertEquals((['dawn', 'sunrise', 'sunset', 'dusk'] as const).map((event) => minute(sunEvent(noon, [59.33, 18.07], event))), ['05:43', '06:29', '14:36', '15:22']);
  assertEquals(minute(sunEvent(noon, [40.71, -74], 'sunset')), '21:44');
  assertEquals(sunEvent(Date.UTC(2026, 5, 21, 11), [78.2, 15.6], 'sunset'), 'up');
  assertEquals(sunEvent(noon, [78.2, 15.6], 'sunrise'), 'down');
  assertEquals(sunEvent(Date.UTC(2026, 5, 21, 11), [64, 22], 'dusk'), 'up', 'the sun sets there at midsummer, but not 6° below the horizon');
  assertEquals(typeof sunEvent(Date.UTC(2026, 5, 21, 11), [64, 22], 'sunset'), 'number');
});

Deno.test('engine: a clock at sunset and a window from sunset until sunrise, and where the sun does not set', () => {
  const yaml = (location: string) => `
nodes:
  evening: {type: clock, at: sunset-10m, location: '${location}', to: [e]}
  dark: {type: between, from: sunset, until: sunrise, location: '${location}', to: [d]}
  e: {type: debug}
  d: {type: debug}
`;
  const { engine, clock, logs } = engineOf(yaml('59.33, 18.07')); // a Monday, 06:00 UTC: before sunrise there
  engine.prime({});
  assertEquals(engine.status().dark.value, true);
  const seen = (node: string) => logs.filter((log) => log.node === node).map((log) => log.value);
  const sunset = sunEvent(clock.now + 6 * 60 * MIN, [59.33, 18.07], 'sunset') as number;
  for (let i = 0; i < 24 * 60; i++) {
    clock.advance(MIN);
    engine.tick(clock.now);
  }
  const at = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  assertEquals(seen('e'), [at(sunset - 10 * MIN)]);
  assertEquals(seen('d'), [false, true], 'out of the window at sunrise, in it at sunset');

  const polar = engineOf(yaml('78.2, 15.6')); // November there is polar night: the sun neither rises nor sets
  polar.engine.prime({});
  for (let i = 0; i < 24 * 60; i++) {
    polar.clock.advance(MIN);
    polar.engine.tick(polar.clock.now);
  }
  assertEquals(polar.engine.status().dark.value, true, 'dark all day');
  assertEquals(polar.logs.filter((log) => log.node === 'e'), [], 'no sunset to go off at');
});

Deno.test('engine: priming sets state without acting, and a timer counts from the reading', async () => {
  const restarted = (motionAt: number) => {
    const clock = new FakeClock();
    const run = engineOf(MOTION_LIGHT, { clock });
    run.engine.prime({
      values: new Map([
        ['hall-sensor/motion', { value: false, at: clock.now - motionAt }],
        ['hall-sensor/illuminance', { value: 10, at: clock.now - motionAt }],
        ['hall-lamp/switch-0', { value: 'on', at: clock.now - motionAt }],
      ]),
    });
    return run;
  };
  const recent = restarted(4 * MIN);
  recent.clock.advance(0);
  await recent.engine.idle();
  assertEquals(recent.acts, [], 'not yet');
  recent.clock.advance(MIN);
  await recent.engine.idle();
  assertEquals(recent.acts, ['off > hall-lamp/switch-0'], 'five minutes after the motion, not after the restart');

  const long = restarted(60 * MIN);
  long.clock.advance(10 * MIN);
  await long.engine.idle();
  assertEquals(long.acts, [], 'a lamp switched on long after the motion ended stays on');

  const lit = engineOf(MOTION_LIGHT);
  lit.engine.prime({ values: new Map([['hall-sensor/motion', { value: true, at: lit.clock.now }], ['hall-sensor/illuminance', { value: 10, at: lit.clock.now }]]) });
  await lit.engine.idle();
  assertEquals(lit.acts, [], 'priming runs no action');
  assertEquals(lit.engine.status()['dark-and-moving'].value, true);
});

Deno.test('engine: a quiet message moves state but acts on nothing, and a stale delay is dropped', async () => {
  const { engine, clock, acts, logs, reading } = engineOf(`
nodes:
  press: {type: device, endpoint: porch/input-0, to: [toggle, later]}
  toggle: {type: control, endpoint: hall-lamp/switch-0, value: toggle}
  later: {type: delay, for: 5s, to: [shown]}
  shown: {type: debug}
`);
  reading('porch/input-0', 'single', { event: true, quiet: true, at: clock.now - 2 * MIN });
  clock.advance(MIN);
  await engine.idle();
  assertEquals([acts, logs], [[], []]);
  reading('porch/input-0', 'single', { event: true, quiet: true, at: clock.now - 1000 });
  clock.advance(MIN);
  await engine.idle();
  assertEquals(acts, []);
  assertEquals(logs.map((log) => log.node), ['shown'], 'a delay still due when it is heard goes on');
});

Deno.test('engine: a control is not written to a value it has, and passes the message on', async () => {
  const { engine, acts, logs, reading } = engineOf(`
nodes:
  in: {type: device, endpoint: a/b, to: [follow]}
  follow: {type: control, endpoint: hall-lamp/switch-0, to: [after]}
  after: {type: debug}
`);
  reading('hall-lamp/switch-0', 'on');
  reading('a/b', true);
  reading('a/b', false);
  reading('a/b', null);
  await engine.idle();
  assertEquals(acts, ['off > hall-lamp/switch-0']);
  assertEquals(logs.filter((log) => log.kind === 'debug').map((log) => log.value), [true, false]);
});

Deno.test('engine: deadlines are kept over a restart, and late ones are done at once', () => {
  const yaml = `
nodes:
  in: {type: device, endpoint: a/b, to: [later]}
  later: {type: delay, for: 10m, to: [shown]}
  shown: {type: debug}
`;
  const before = engineOf(yaml);
  before.reading('a/b', 7);
  const pending = before.engine.pending();
  assertEquals(pending.map((each) => [each.node, each.value]), [['later', 7]]);
  before.engine.stop();

  const clock = new FakeClock();
  clock.now = before.clock.now + 15 * MIN;
  const after = engineOf(yaml, { clock });
  after.engine.prime({}, { deadlines: pending });
  clock.advance(0);
  assertEquals(after.logs.map((log) => [log.kind, log.value ?? null]), [['late', null], ['debug', 7]]);
});

/**
 * An automation stopped `down` ms and started again with what it kept and `readings`, as `<value>@<ms before the start>`.
 * `missed` came while it was stopped, and are handed on after the start as the service does from its queue: quiet when
 * they are more than a minute old.
 */
const restartedAfter = async (
  yaml: string,
  down: number,
  before: (run: ReturnType<typeof engineOf>) => void,
  readings: Record<string, [Value, number]>,
  missed: [string, Value, number][] = [],
) => {
  const first = engineOf(yaml);
  before(first);
  await first.engine.idle();
  const kept = first.engine.keeps();
  first.engine.stop();
  const clock = new FakeClock();
  clock.now = first.clock.now + down;
  const run = engineOf(yaml, { clock });
  run.engine.prime({ values: new Map(Object.entries(readings).map(([key, [value, ago]]) => [key, { value, at: clock.now - ago }])) }, { ...kept, maxLateMs: MIN });
  clock.advance(0);
  for (const [endpoint, value, ago] of missed) run.reading(endpoint, value, { at: clock.now - ago, quiet: ago > MIN });
  run.engine.caughtUp();
  clock.advance(0);
  await run.engine.idle();
  return { ...run, late: () => run.logs.filter((log) => log.kind === 'late').map((log) => log.node) };
};

Deno.test('engine: a timer that ran out while the engine was stopped switches the lamp off, with its reading still there', async () => {
  // The motion ended, and a minute later the engine stopped with four to go.
  const ended = (run: ReturnType<typeof engineOf>) => {
    run.reading('hall-sensor/motion', true);
    run.reading('hall-sensor/motion', false);
    run.clock.advance(MIN);
  };
  const start = (down: number, extra: Record<string, [Value, number]> = {}) =>
    restartedAfter(MOTION_LIGHT, down, ended, { 'hall-sensor/motion': [false, down + MIN], 'hall-lamp/switch-0': ['on', down + MIN], ...extra });

  const late = await start(4.5 * MIN);
  assertEquals([late.acts, late.late()], [['off > hall-lamp/switch-0'], ['linger']]);
  late.clock.advance(10 * MIN);
  await late.engine.idle();
  assertEquals(late.acts.length, 1, 'once');

  const tooLate = await start(5.5 * MIN);
  tooLate.clock.advance(10 * MIN);
  await tooLate.engine.idle();
  assertEquals([tooLate.acts, tooLate.late(), tooLate.engine.status().linger.value], [[], [], false], 'more than a minute late, it is only the state it is in');

  const intime = await start(MIN);
  assertEquals(intime.acts, []);
  intime.clock.advance(3 * MIN);
  await intime.engine.idle();
  assertEquals([intime.acts, intime.late()], [['off > hall-lamp/switch-0'], []], 'five minutes after the motion ended');

  const moving = await start(4.5 * MIN, { 'hall-sensor/motion': [true, MIN] });
  moving.clock.advance(10 * MIN);
  await moving.engine.idle();
  assertEquals([moving.acts, moving.late()], [[], []], 'motion again while it was stopped: the lamp stays on');

  const again = await start(4.5 * MIN, { 'hall-sensor/motion': [false, MIN] });
  assertEquals([again.acts, again.late()], [[], []], 'motion came and ended again: it waits anew');
  again.clock.advance(4 * MIN);
  await again.engine.idle();
  assertEquals(again.acts, ['off > hall-lamp/switch-0']);
});

Deno.test('engine: a timer that had run out before the engine stopped switches nothing at its start', async () => {
  const run = await restartedAfter(
    MOTION_LIGHT,
    MIN / 2,
    ({ reading, clock }) => {
      reading('hall-sensor/motion', true);
      reading('hall-sensor/motion', false);
      clock.advance(5 * MIN);
    },
    { 'hall-sensor/motion': [false, 5.5 * MIN], 'hall-lamp/switch-0': ['on', MIN / 4] },
  );
  run.clock.advance(10 * MIN);
  await run.engine.idle();
  assertEquals([run.acts, run.late()], [[], []], 'the lamp switched on by hand since stays on');
});

Deno.test('engine: a timer whose wait began after its latest reading runs as long over a restart or an edit', async () => {
  const lamp = (nodes: string) => `
nodes:
  one: {type: device, endpoint: hall-sensor/motion, to: [${nodes.includes('either') ? 'either' : 'linger'}]}
  ${nodes}
  linger: {type: timer, off-after: 5m, to: {false: [lamp]}}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  const pressed = lamp('press: {type: device, endpoint: hall-button/input-0, to: [linger]}');
  const either = lamp('two: {type: device, endpoint: stairs-sensor/motion, to: [either]}\n  either: {type: or, to: [linger]}');
  // The motion ended at 3 min, and the wait began at 4, with a press or the other sensor's end; started again at 5.
  const began = (last: (run: ReturnType<typeof engineOf>) => void) => (run: ReturnType<typeof engineOf>) => {
    run.reading('hall-sensor/motion', true);
    run.clock.advance(3 * MIN);
    run.reading('hall-sensor/motion', false);
    run.clock.advance(MIN);
    last(run);
  };
  const press = began(({ reading }) => reading('hall-button/input-0', 'single', { event: true }));
  assertEquals(await goesOn(pressed, press, { 'hall-sensor/motion': [false, 2 * MIN] }), both(['off@4']), 'a press');

  const other = (run: ReturnType<typeof engineOf>) => {
    run.reading('stairs-sensor/motion', true);
    began(({ reading }) => reading('stairs-sensor/motion', false))(run);
  };
  assertEquals(await goesOn(either, other, { 'hall-sensor/motion': [false, 2 * MIN], 'stairs-sensor/motion': [false, MIN] }), both(['off@4']), 'another sensor');

  // Kept by 0.6.1, which kept no more than the deadlines.
  const unsaid = engineOf(either);
  const { now } = unsaid.clock;
  unsaid.engine.prime({ values: new Map([['hall-sensor/motion', { value: false, at: now - 2 * MIN }], ['stairs-sensor/motion', { value: false, at: now - MIN }]]) }, {
    deadlines: [{ node: 'linger', due: now + 4 * MIN }],
    maxLateMs: MIN,
  });
  assertEquals(unsaid.engine.pending(), [{ node: 'linger', due: now + 4 * MIN }], 'another sensor, without what the nodes had sent');

  const since = await restartedAfter(pressed, MIN, press, { 'hall-sensor/motion': [false, MIN / 2] }, [['hall-sensor/motion', false, MIN / 2]]);
  assertEquals(since.engine.pending().map((each) => each.due - since.clock.now), [4.5 * MIN], 'motion that ended while it was stopped counts from then');

  const moving = await restartedAfter(pressed, MIN, press, { 'hall-sensor/motion': [true, MIN / 2] }, [['hall-sensor/motion', true, MIN / 2]]);
  assertEquals(moving.engine.pending(), [], 'motion again while it was stopped ends the wait');
});

Deno.test('engine: a held that ran out while the engine was stopped is sent, unless a reading ended it', async () => {
  const yaml = `
nodes:
  door: {type: device, endpoint: hall-door/open, to: [open-long]}
  open-long: {type: held, for: 5m, to: {true: [warn]}}
  warn: {type: control, endpoint: hall-lamp/switch-0, value: on}
`;
  const start = (down: number, reading: [Value, number]) =>
    restartedAfter(yaml, down, (run) => {
      run.reading('hall-door/open', true);
      run.clock.advance(MIN);
    }, { 'hall-door/open': reading });
  const late = await start(4.5 * MIN, [true, 5.5 * MIN]);
  assertEquals([late.acts, late.late()], [['on > hall-lamp/switch-0'], ['open-long']]);
  assertEquals((await start(5.5 * MIN, [true, 6.5 * MIN])).acts, [], 'more than a minute late');
  const closed = await start(4.5 * MIN, [false, MIN]);
  closed.clock.advance(10 * MIN);
  await closed.engine.idle();
  assertEquals([closed.acts, closed.late()], [[], []], 'closed while it was stopped');
});

/** A lamp that warns of a door open for five minutes, by `nodes` between the two. */
const doorWarning = (nodes = 'open-long: {type: held, for: 5m, to: {true: [warn]}}', first = 'open-long') => `
nodes:
  door: {type: device, endpoint: hall-door/open, to: [${first}]}
  ${nodes}
  warn: {type: control, endpoint: hall-lamp/switch-0, value: on}
`;

Deno.test('engine: a held whose sensor repeats its reading waits on over a restart, from the first', async () => {
  // Open at 0 and said again at 4 min; stopped at 4.
  const repeated = (run: ReturnType<typeof engineOf>) => {
    run.reading('hall-door/open', true);
    run.clock.advance(4 * MIN);
    run.reading('hall-door/open', true);
  };
  const compared = doorWarning('is-open: {type: compare, is: true, to: [open-long]}\n  open-long: {type: held, for: 5m, to: {true: [warn]}}', 'is-open');
  for (const yaml of [doorWarning(), compared]) {
    const start = (down: number, last: [Value, number] = [true, down], missed: [string, Value, number][] = []) =>
      restartedAfter(yaml, down, repeated, { 'hall-door/open': last }, missed);

    const intime = await start(MIN / 2);
    assertEquals(intime.acts, []);
    assertEquals(intime.engine.pending().map((each) => each.due - intime.clock.now), [MIN / 2], 'due five minutes after it was opened');
    intime.clock.advance(MIN / 2);
    await intime.engine.idle();
    assertEquals([intime.acts, intime.late()], [['on > hall-lamp/switch-0'], []]);
    intime.clock.advance(20 * MIN);
    await intime.engine.idle();
    assertEquals(intime.acts.length, 1, 'once');

    const late = await start(1.5 * MIN);
    assertEquals([late.acts, late.late()], [['on > hall-lamp/switch-0'], ['open-long']]);

    const meanwhile = await start(1.5 * MIN, [true, 10 * SEC], [['hall-door/open', true, 10 * SEC]]);
    assertEquals([meanwhile.acts, meanwhile.late()], [['on > hall-lamp/switch-0'], ['open-long']], 'said again while it was stopped');

    const tooLate = await start(3 * MIN, [true, 90 * SEC], [['hall-door/open', true, 90 * SEC]]);
    tooLate.clock.advance(20 * MIN);
    await tooLate.engine.idle();
    assertEquals([tooLate.acts, tooLate.late(), tooLate.engine.status()['open-long'].value], [[], [], true], 'more than a minute late, it is only the state it is in');
  }
});

Deno.test('engine: a door closed and opened again while the engine was stopped waits anew', async () => {
  for (const down of [MIN / 2, 1.5 * MIN, 4 * MIN]) {
    const run = await restartedAfter(
      doorWarning(),
      down,
      ({ reading, clock }) => {
        reading('hall-door/open', true);
        clock.advance(4 * MIN);
      },
      { 'hall-door/open': [true, 10 * SEC] },
      [['hall-door/open', false, 20 * SEC], ['hall-door/open', true, 10 * SEC]],
    );
    run.clock.advance(5 * MIN - 11 * SEC);
    await run.engine.idle();
    assertEquals([run.acts, run.late()], [[], []], `stopped for ${down / MIN} min`);
    run.clock.advance(SEC);
    await run.engine.idle();
    assertEquals([run.acts, run.late()], [['on > hall-lamp/switch-0'], []], `stopped for ${down / MIN} min`);
  }
});

/** A warning when two freezers, joined by `join`, have been too warm for five minutes. */
const freezersWarning = (join: string) => `
nodes:
  one: {type: device, endpoint: freezer-1/temperature, to: [${join.includes('aggregate') ? 'joined' : 'one-warm'}]}
  two: {type: device, endpoint: freezer-2/temperature, to: [${join.includes('aggregate') ? 'joined' : 'two-warm'}]}
  ${join}
  warm-long: {type: held, for: 5m, to: {true: [warn]}}
  warn: {type: control, endpoint: hall-lamp/switch-0, value: on}
`;
const COMPARED = 'one-warm: {type: compare, above: -10, to: [joined]}\n  two-warm: {type: compare, above: -10, to: [joined]}\n  ';
const JOINS: { join: string; one: number; two: number }[] = [
  { join: `${COMPARED}joined: {type: and, to: [warm-long]}`, one: -5, two: -5 },
  { join: `${COMPARED}joined: {type: or, to: [warm-long]}`, one: -20, two: -5 },
  { join: 'joined: {type: aggregate, fn: max, to: [warm]}\n  warm: {type: compare, above: -10, to: [warm-long]}', one: -20, two: -5 },
];

Deno.test('engine: a held behind a node that joins several waits on over a restart when each was reported since', async () => {
  for (const { join, one, two } of JOINS) {
    const yaml = freezersWarning(join);
    for (const [first, second] of [['freezer-1', 'freezer-2'], ['freezer-2', 'freezer-1']]) {
      const degrees: Record<string, number> = { 'freezer-1': one, 'freezer-2': two };
      // Too warm at 0; the first said so again at 3 min and the second at 4, a degree apart; stopped at 4.
      const again = ({ reading, clock }: ReturnType<typeof engineOf>) => {
        reading(`${first}/temperature`, degrees[first]);
        reading(`${second}/temperature`, degrees[second]);
        clock.advance(3 * MIN);
        reading(`${first}/temperature`, degrees[first] + 1);
        clock.advance(MIN);
        reading(`${second}/temperature`, degrees[second] + 1);
      };
      const start = (down: number, missed: [string, Value, number][] = [], last: Record<string, [Value, number]> = {}) =>
        restartedAfter(yaml, down, again, {
          [`${first}/temperature`]: [degrees[first] + 1, down + MIN],
          [`${second}/temperature`]: [degrees[second] + 1, down],
          ...last,
        }, missed);
      const what = `${join}, ${first} first`;

      const intime = await start(MIN / 2);
      assertEquals([intime.acts, intime.engine.pending().map((each) => each.due - intime.clock.now)], [[], [MIN / 2]], what);
      intime.clock.advance(20 * MIN);
      await intime.engine.idle();
      assertEquals([intime.acts, intime.late()], [['on > hall-lamp/switch-0'], []], what);

      const late = await start(1.5 * MIN);
      assertEquals([late.acts, late.late()], [['on > hall-lamp/switch-0'], ['warm-long']], what);

      const cold = await start(1.5 * MIN, [['freezer-2/temperature', -20, 10 * SEC]], { 'freezer-2/temperature': [-20, 10 * SEC] });
      cold.clock.advance(20 * MIN);
      await cold.engine.idle();
      assertEquals([cold.acts, cold.late()], [[], []], `${what}: cold while it was stopped`);

      const dipped = await start(1.5 * MIN, [['freezer-2/temperature', -20, 20 * SEC], ['freezer-2/temperature', -5, 10 * SEC]], { 'freezer-2/temperature': [-5, 10 * SEC] });
      dipped.clock.advance(5 * MIN - 11 * SEC);
      await dipped.engine.idle();
      assertEquals([dipped.acts, dipped.late()], [[], []], `${what}: cold for a while when it was stopped`);
      dipped.clock.advance(SEC);
      await dipped.engine.idle();
      assertEquals([dipped.acts, dipped.late()], [['on > hall-lamp/switch-0'], []], what);
    }
  }
});

Deno.test('engine: a held wired to two sensors goes by the last of them that spoke, over a restart too', async () => {
  const yaml = `
nodes:
  one: {type: device, endpoint: front/open, to: [open-long]}
  two: {type: device, endpoint: back/open, to: [open-long]}
  open-long: {type: held, for: 5m, to: {true: [warn]}}
  warn: {type: control, endpoint: hall-lamp/switch-0, value: on}
`;
  const opened = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('front/open', true);
    clock.advance(4 * MIN);
  };
  const missed: [string, Value, number][] = [['front/open', false, 20 * SEC], ['back/open', true, 10 * SEC]];
  const run = await restartedAfter(yaml, 1.5 * MIN, opened, { 'front/open': [false, 20 * SEC], 'back/open': [true, 10 * SEC] }, missed);
  assertEquals([run.acts, run.engine.pending().map((each) => each.due - run.clock.now)], [[], [5 * MIN - 10 * SEC]]);
});

Deno.test('engine: stopped again before it heard what had come, a held still waits from the first reading', async () => {
  const run = engineOf(doorWarning());
  const now = run.clock.now;
  run.engine.prime({ values: new Map([['hall-door/open', { value: true, at: now - MIN }]]) }, {
    deadlines: [{ node: 'open-long', due: now + MIN }],
    sent: {},
    maxLateMs: MIN,
  });
  assertEquals(run.engine.pending(), [{ node: 'open-long', due: now + MIN }]);
});

Deno.test('engine: a held that was sent before a restart is not sent again when its sensor repeats its reading', async () => {
  const opened = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('hall-door/open', true);
    clock.advance(8 * MIN);
    reading('hall-door/open', true);
  };
  for (const missed of [[], [['hall-door/open', true, 10 * SEC]]] as [string, Value, number][][]) {
    const run = await restartedAfter(doorWarning(), MIN, opened, { 'hall-door/open': [true, missed.length ? 10 * SEC : MIN] }, missed);
    assertEquals(run.engine.status()['open-long'].value, true);
    run.clock.advance(20 * MIN);
    await run.engine.idle();
    assertEquals([run.acts, run.engine.sent()], [[], { 'open-long': true }], missed.length ? 'said again while it was stopped' : 'said again before');
  }

  const again = await restartedAfter(doorWarning(), MIN, opened, { 'hall-door/open': [true, 10 * SEC] }, [['hall-door/open', false, 20 * SEC], [
    'hall-door/open',
    true,
    10 * SEC,
  ]]);
  again.clock.advance(5 * MIN);
  await again.engine.idle();
  assertEquals(again.acts, ['on > hall-lamp/switch-0'], 'closed and opened again: it is sent anew');
});

/** The automation `yaml` stopped where `before` leaves it, changed to `next`, and started `down` ms later with `readings`, as `restartedAfter`. */
const changedWhileStopped = async (
  yaml: string,
  next: string,
  down: number,
  before: (run: ReturnType<typeof engineOf>) => void,
  readings: Record<string, [Value, number]>,
) => {
  const first = engineOf(yaml);
  before(first);
  await first.engine.idle();
  const kept = first.engine.keeps();
  first.engine.stop();
  const clock = new FakeClock();
  clock.now = first.clock.now + down;
  const run = engineOf(next, { clock });
  const values = new Map(Object.entries(readings).map(([key, [value, ago]]) => [key, { value, at: clock.now - ago }]));
  run.engine.prime({ values }, { ...handedOver(kept, automationOf(yaml), automationOf(next), clock.now), maxLateMs: MIN });
  run.engine.caughtUp();
  const after = async (ms: number) => {
    clock.advance(ms);
    await run.engine.idle();
    return run.acts;
  };
  await after(0);
  return { ...run, after, late: () => run.logs.filter((log) => log.kind === 'late').map((log) => log.node) };
};

Deno.test('engine: a held that hears another sensor since the engine stopped waits anew for it', async () => {
  const shed = doorWarning().replace('hall-door/open', 'shed-door/open');
  assert(shed !== doorWarning());
  const readings: Record<string, [Value, number]> = { 'hall-door/open': [true, 20 * MIN], 'shed-door/open': [true, MIN] };
  for (const open of [2, 8]) {
    const run = await changedWhileStopped(doorWarning(), shed, 30 * SEC, ({ reading, clock }) => {
      reading('hall-door/open', true);
      clock.advance(open * MIN);
    }, readings);
    assertEquals(await run.after(3.5 * MIN), [], `the hall door open for ${open} min`);
    assertEquals(await run.after(MIN), ['on > hall-lamp/switch-0'], `the hall door open for ${open} min`);
  }
});

Deno.test('engine: a wait given another time while the engine was stopped waits that long from when it began', async () => {
  const lamp = (wait: string) => `
nodes:
  motion: {type: device, endpoint: hall-sensor/motion, to: [linger]}
  linger: {type: timer, off-after: ${wait}, to: {false: [lamp-off]}}
  lamp-off: {type: control, endpoint: hall-lamp/switch-0, value: off}
`;
  // The motion ended 4 min before the engine stopped.
  const ended = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('hall-sensor/motion', true);
    reading('hall-sensor/motion', false);
    clock.advance(4 * MIN);
  };
  const off = ['off > hall-lamp/switch-0'];
  const changed = (from: string, to: string, down: number, motion: [Value, number] = [false, down + 4 * MIN]) =>
    changedWhileStopped(lamp(from), lamp(to), down, ended, { 'hall-sensor/motion': motion });

  const longer = await changed('5m', '10m', 3 * MIN);
  assertEquals(await longer.after(2.5 * MIN), []);
  assertEquals(await longer.after(MIN), off, 'though the old time ran out long before the start');

  assertEquals((await changed('30m', '3m', 10 * MIN)).acts, off, 'its new time is up, its old one not: now');

  const late = await changed('5m', '3m', 1.5 * MIN);
  assertEquals([late.acts, late.late()], [off, ['linger']], 'as late as with its old time');
  assertEquals(await (await changed('5m', '3m', 10 * MIN)).after(20 * MIN), [], 'too late with its old time, so with a shorter one');

  // Motion again, 7 min ago: longer ago than the new time, but after the wait began.
  assertEquals(await (await changed('30m', '5m', 10 * MIN, [true, 7 * MIN])).after(20 * MIN), [], 'someone is there');
});

/** The automation `yaml` changed to `next` where `before` leaves it, as the service does it: primed with `readings`, as `<value>@<ms before>`. */
const editedAfter = async (yaml: string, next: string, before: (run: ReturnType<typeof engineOf>) => void, readings: Record<string, [Value, number]>) => {
  const first = engineOf(yaml);
  before(first);
  await first.engine.idle();
  const { clock } = first;
  const kept = first.engine.handOver(automationOf(next));
  first.engine.stop();
  const run = engineOf(next, { clock });
  run.engine.prime({ values: new Map(Object.entries(readings).map(([key, [value, ago]]) => [key, { value, at: clock.now - ago }])) }, { ...kept, maxLateMs: MIN });
  run.engine.caughtUp();
  const after = async (ms: number) => {
    clock.advance(ms);
    await run.engine.idle();
    return run.acts;
  };
  await after(0);
  return { ...run, after };
};

const heldFor = (wait: string) => doorWarning(`open-long: {type: held, for: ${wait}, to: {true: [warn]}}`);

Deno.test('engine: a held that has sent does not send again when its automation is changed', async () => {
  // Open at 0, sent at 5 min, said again at 8; changed at 9.
  const sent = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('hall-door/open', true);
    clock.advance(8 * MIN);
    reading('hall-door/open', true);
    clock.advance(MIN);
  };
  const changes = { 'what it switches': heldFor('5m').replace('hall-lamp', 'porch-lamp'), 'a shorter wait': heldFor('3m'), 'a longer wait': heldFor('10m') };
  for (const [what, next] of Object.entries(changes)) {
    const run = await editedAfter(heldFor('5m'), next, sent, { 'hall-door/open': [true, MIN] });
    assertEquals(await run.after(20 * MIN), [], what);
    run.reading('hall-door/open', false);
    run.reading('hall-door/open', true);
    assertEquals((await run.after(20 * MIN)).length, 1, `${what}: closed and opened again`);
  }
});

Deno.test('engine: a held fed by presses that has sent does not send again when its automation is changed', async () => {
  const yaml =
    'nodes:\n  go: {type: button, to: [long]}\n  long: {type: held, for: 5m, to: {true: [warn]}}\n  warn: {type: control, endpoint: hall-lamp/switch-0, value: on}\n';
  const run = await editedAfter(yaml, yaml.replace('hall-lamp', 'porch-lamp'), ({ engine, clock }) => {
    engine.press('go');
    clock.advance(6 * MIN);
  }, {});
  run.clock.advance(MIN);
  run.engine.press('go');
  assertEquals(await run.after(20 * MIN), []);
});

Deno.test('engine: a held given another wait while it waits counts it from the same first reading', async () => {
  // Open at 0 and said again at 3 min; changed at 4.
  const waiting = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('hall-door/open', true);
    clock.advance(3 * MIN);
    reading('hall-door/open', true);
    clock.advance(MIN);
  };
  for (const [was, next, left] of [['5m', '5m', MIN], ['5m', '10m', 6 * MIN], ['10m', '5m', MIN], ['10m', '2m', 0]] as const) {
    const run = await editedAfter(heldFor(was), heldFor(next), waiting, { 'hall-door/open': [true, MIN] });
    if (left) assertEquals(await run.after(left - SEC), [], `${was} to ${next}`);
    assertEquals(await run.after(left ? SEC : 0), ['on > hall-lamp/switch-0'], `${was} to ${next}`);
    assertEquals((await run.after(20 * MIN)).length, 1, `${was} to ${next}: once`);
  }
});

Deno.test('engine: a held told of something else by a change waits anew, whether it waited or had sent', async () => {
  const other = heldFor('5m').replace('hall-door', 'porch-door');
  for (const minutes of [2, 8]) {
    const opened = ({ reading, clock }: ReturnType<typeof engineOf>) => {
      reading('hall-door/open', true);
      clock.advance(minutes * MIN);
    };
    const open = await editedAfter(heldFor('5m'), other, opened, { 'porch-door/open': [true, MIN] });
    assertEquals(await open.after(4 * MIN - SEC), [], `after ${minutes} min`);
    assertEquals(await open.after(SEC), ['on > hall-lamp/switch-0'], `after ${minutes} min`);

    const closed = await editedAfter(heldFor('5m'), other, opened, { 'porch-door/open': [false, 60 * MIN] });
    assertEquals(await closed.after(20 * MIN), [], 'the other door is closed');
  }
});

/** Stops and starts `yaml` again, or changes what it switches, a minute after `before`; the lamp's writes after that, by minute. */
const goesOn = async (yaml: string, before: (run: ReturnType<typeof engineOf>) => void, readings: Record<string, [Value, number]>, minutes = 90) => {
  const written = async (run: ReturnType<typeof engineOf>) => {
    const acts: string[] = [];
    for (let minute = 0; minute <= minutes; minute++) {
      if (minute) run.clock.advance(MIN);
      await run.engine.idle();
      acts.push(...run.acts.splice(0).map((act) => `${act.split(' ')[0]}@${minute}`));
    }
    return acts;
  };
  const restarted = await restartedAfter(yaml, MIN, before, readings);
  const edited = await editedAfter(yaml, yaml.replace('hall-lamp', 'porch-lamp'), (run) => {
    before(run);
    run.clock.advance(MIN);
  }, readings);
  return { restarted: await written(restarted), edited: await written(edited) };
};
const both = (acts: string[]) => ({ restarted: acts, edited: acts });

/** A lamp switched by `nodes`, the first of them `node`, told by a/b. */
const lampAfter = (nodes: string) => `
nodes:
  in: {type: device, endpoint: a/b, to: [node]}
  ${nodes}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
/** Each node that sends only changes, true once it is told true. */
const CHANGES = {
  compare: 'node: {type: compare, is: true, to: [wait]}',
  held: 'node: {type: held, for: 5m, to: [wait]}',
  not: 'node: {type: compare, is: false, to: [no]}\n  no: {type: not, to: [wait]}',
  and: 'node: {type: and, to: [wait]}',
  aggregate: 'node: {type: aggregate, fn: any, to: [wait]}',
  'through a set': 'node: {type: compare, is: true, to: [set]}\n  set: {type: set, value: true, to: [wait]}',
};
const WAITS = ['wait: {type: delay, for: 10m, to: [lamp]}', 'wait: {type: debounce, for: 10m, to: [lamp]}'];

Deno.test('engine: a delay or debounce after a node that has sent does not run again when the sensor repeats its reading', async () => {
  for (const [what, node] of Object.entries(CHANGES)) {
    for (const wait of WAITS) {
      const yaml = lampAfter(`${node}\n  ${wait}`);
      const repeated = ({ reading, clock, acts }: ReturnType<typeof engineOf>) => {
        reading('a/b', true);
        clock.advance(60 * MIN);
        reading('a/b', true);
        acts.length = 0;
      };
      assertEquals(await goesOn(yaml, repeated, { 'a/b': [true, MIN] }), both([]), `${what}, ${wait}`);
    }
  }
});

Deno.test('engine: a delay or debounce that waits goes on from what began it when the sensor repeats its reading', async () => {
  for (const wait of WAITS) {
    // True at 0 and again at 6 min; started again at 7.
    const waiting = ({ reading, clock }: ReturnType<typeof engineOf>) => {
      reading('a/b', true);
      clock.advance(6 * MIN);
      reading('a/b', true);
    };
    assertEquals(await goesOn(lampAfter(`${CHANGES.compare}\n  ${wait}`), waiting, { 'a/b': [true, MIN] }), both(['on@3']), wait);
  }
});

Deno.test('engine: a delay after a node that joins several is not run by what that says before it has heard them all', async () => {
  const yaml = (join: string) => `
nodes:
  one: {type: device, endpoint: a/b, to: [node]}
  two: {type: device, endpoint: c/d, to: [node]}
  node: {type: ${join}, to: [wait]}
  wait: {type: delay, for: 10m, to: [lamp]}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  for (const [join, one, two] of [['and', true, true], ['or', false, true], ['aggregate, fn: max', 1, 3]] as [string, Value, Value][]) {
    const repeated = ({ reading, clock }: ReturnType<typeof engineOf>) => {
      reading('a/b', one);
      reading('c/d', two);
      clock.advance(58 * MIN);
      reading('a/b', one);
      clock.advance(MIN);
      reading('c/d', two);
    };
    assertEquals(await goesOn(yaml(join), repeated, { 'a/b': [one, 2 * MIN], 'c/d': [two, MIN] }), both([]), join);
  }
});

Deno.test('engine: a timer after a node that has sent goes by the first of the readings that say the same', async () => {
  const yaml = lampAfter('node: {type: compare, is: true, to: [wait]}\n  wait: {type: timer, off-after: 10m, to: {false: [lamp]}}');
  const ended = (minutes: number) => ({ reading, clock, acts }: ReturnType<typeof engineOf>) => {
    reading('a/b', true);
    reading('a/b', false);
    clock.advance(minutes * MIN);
    reading('a/b', false);
    acts.length = 0;
  };
  assertEquals(await goesOn(yaml, ended(60), { 'a/b': [false, MIN] }), both([]), 'it had run out');
  assertEquals(await goesOn(yaml, ended(6), { 'a/b': [false, MIN] }), both(['off@3']), 'it still waited');
  assertEquals(
    await goesOn(lampAfter('node: {type: timer, off-after: 10m, to: {false: [lamp]}}'), ended(60), { 'a/b': [false, MIN] }),
    both([]),
    'right after the sensor',
  );
});

Deno.test('engine: what a delay had sent on is known to the nodes after it over a restart and an edit', async () => {
  const yaml = `
nodes:
  in: {type: device, endpoint: a/b, to: [node]}
  node: {type: compare, is: true, to: [wait]}
  wait: {type: delay, for: 10m, to: [and]}
  dark: {type: device, endpoint: c/d, to: [and]}
  and: {type: and, to: {true: [lamp]}}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  const before = (run: ReturnType<typeof engineOf>) => {
    run.reading('a/b', true);
    run.reading('c/d', false);
    run.clock.advance(60 * MIN);
    run.reading('a/b', true);
  };
  const readings: Record<string, [Value, number]> = { 'a/b': [true, MIN], 'c/d': [false, 61 * MIN] };
  const run = await restartedAfter(yaml, MIN, before, readings);
  run.reading('c/d', true);
  await run.engine.idle();
  assertEquals(run.acts, ['on > hall-lamp/switch-0']);

  // It still waits: the nodes after it hear of it when it is due.
  const waiting = await restartedAfter(yaml, MIN, ({ reading, clock }) => {
    reading('c/d', true);
    reading('a/b', true);
    clock.advance(6 * MIN);
    reading('a/b', true);
  }, { 'a/b': [true, MIN], 'c/d': [true, 7 * MIN] });
  assertEquals(waiting.acts, []);
  waiting.clock.advance(3 * MIN);
  await waiting.engine.idle();
  assertEquals(waiting.acts, ['on > hall-lamp/switch-0']);
});

Deno.test('engine: a node after a delay that still waits says nothing it had said already', async () => {
  const yaml = lampAfter(`node: {type: aggregate, fn: max, to: [wait]}\n  ${WAITS[0].replace('[lamp]', '[not]')}\n  not: {type: not, to: [lamp]}`);
  const waiting = ({ reading, clock, acts }: ReturnType<typeof engineOf>) => {
    reading('a/b', 2);
    clock.advance(20 * MIN);
    reading('a/b', 3);
    acts.length = 0;
  };
  assertEquals(await goesOn(yaml, waiting, { 'a/b': [3, MIN] }), both([]));
});

Deno.test('engine: a held after a node that waits goes on with its own wait over a restart and an edit', async () => {
  const held = 'long: {type: held, for: 30m, to: [lamp]}';
  const chains: [string, Value, number][] = [
    [`node: {type: compare, is: true, to: [wait]}\n  wait: {type: delay, for: 10m, to: [long]}\n  ${held}`, true, 40],
    [`node: {type: compare, is: true, to: [wait]}\n  wait: {type: debounce, for: 10m, to: [long]}\n  ${held}`, true, 40],
    [`node: {type: compare, is: true, to: [wait]}\n  wait: {type: timer, off-after: 10m, to: [not]}\n  not: {type: not, to: [long]}\n  ${held}`, false, 40],
  ];
  for (const [nodes, value, due] of chains) {
    for (const [stopped, last] of [[11, 0], [15, 0], [28, 0], [28, 20], [38, 20]]) {
      const told = ({ reading, clock, acts }: ReturnType<typeof engineOf>) => {
        reading('a/b', value);
        clock.advance(last * MIN);
        if (last) reading('a/b', value);
        clock.advance((stopped - last) * MIN);
        acts.length = 0;
      };
      const started = stopped + 1;
      assertEquals(await goesOn(lampAfter(nodes), told, { 'a/b': [value, (started - last) * MIN] }), both([`on@${due - started}`]), `${nodes}, stopped at ${stopped}`);
    }
  }
});

Deno.test('engine: what a delay had sent on does not begin the time of a throttle after it', async () => {
  const yaml = lampAfter('node: {type: compare, is: true, to: [wait]}\n  wait: {type: delay, for: 1m, to: [seldom]}\n  seldom: {type: throttle, for: 30m, to: [lamp]}');
  const run = await restartedAfter(yaml, MIN, ({ reading, clock }) => {
    reading('a/b', true);
    clock.advance(40 * MIN);
    reading('a/b', true);
  }, { 'a/b': [true, MIN] });
  run.reading('a/b', false);
  run.clock.advance(MIN);
  await run.engine.idle();
  assertEquals(run.acts, ['off > hall-lamp/switch-0']);
});

Deno.test('engine: a delay after a node that says something new over a restart waits from that reading', async () => {
  const yaml = lampAfter(`${CHANGES.compare}\n  ${WAITS[0]}`);
  const run = await restartedAfter(yaml, 2 * MIN, ({ reading }) => reading('a/b', false), { 'a/b': [true, MIN] });
  run.clock.advance(20 * MIN);
  await run.engine.idle();
  assertEquals(run.acts.at(-1), 'on > hall-lamp/switch-0');
});

Deno.test('engine: a wait given another length by a change counts it from the same reading, and is sent once', async () => {
  const nodes: Record<string, (wait: string) => string> = {
    delay: (wait) => `${CHANGES.compare}\n  wait: {type: delay, for: ${wait}, to: [lamp]}`,
    'delay after the sensor': (wait) => `node: {type: delay, for: ${wait}, to: [lamp]}`,
    debounce: (wait) => `${CHANGES.compare}\n  wait: {type: debounce, for: ${wait}, to: [lamp]}`,
    timer: (wait) => `node: {type: compare, is: false, to: [wait]}\n  wait: {type: timer, off-after: ${wait}, to: {false: [lamp]}}`,
  };
  for (const [what, node] of Object.entries(nodes)) {
    // Told at 0; changed at 4.
    const told = ({ reading, clock }: ReturnType<typeof engineOf>) => {
      reading('a/b', true);
      clock.advance(4 * MIN);
    };
    for (const [next, left] of [['20m', 16], ['6m', 2], ['2m', 0]] as const) {
      const run = await editedAfter(lampAfter(node('10m')), lampAfter(node(next)), told, { 'a/b': [true, 4 * MIN] });
      if (left) assertEquals(await run.after(left * MIN - SEC), [], `${what} to ${next}`);
      assertEquals((await run.after(left ? SEC : 0)).length, 1, `${what} to ${next}`);
      assertEquals((await run.after(60 * MIN)).length, 1, `${what} to ${next}: once`);
    }
    // Told at 0 and sent at 10; told again at 60, changed at 61.
    const sent = ({ reading, clock }: ReturnType<typeof engineOf>) => {
      reading('a/b', true);
      clock.advance(60 * MIN);
      if (what !== 'delay after the sensor') reading('a/b', true);
      clock.advance(MIN);
    };
    const run = await editedAfter(lampAfter(node('10m')), lampAfter(node('20m')), sent, { 'a/b': [true, what === 'delay after the sensor' ? 61 * MIN : MIN] });
    assertEquals(await run.after(60 * MIN), [], `${what}: it had sent`);
  }
});

Deno.test('engine: a reading on its way when an automation is changed acts, but not where the change alone makes a difference', async () => {
  const warm = (above: number, lamp = 'hall-lamp') => `
nodes:
  in: {type: device, endpoint: freezer/temperature, to: [warm]}
  warm: {type: compare, above: ${above}, to: {true: [warn]}}
  warn: {type: control, endpoint: ${lamp}/switch-0, value: on}
`;
  const cold = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('freezer/temperature', -12);
    clock.advance(MIN);
  };
  const onItsWay = await editedAfter(warm(-10), warm(-10, 'porch-lamp'), cold, { 'freezer/temperature': [-5, SEC] });
  onItsWay.reading('freezer/temperature', -5, { at: onItsWay.clock.now - SEC });
  assertEquals(await onItsWay.after(0), ['on > porch-lamp/switch-0']);

  const lowered = await editedAfter(warm(-10), warm(-15), cold, { 'freezer/temperature': [-12, SEC] });
  lowered.reading('freezer/temperature', -12, { at: lowered.clock.now - SEC });
  assertEquals(await lowered.after(0), []);
});

Deno.test('graph: a change tells otherwise the nodes it touches and those after them, not by how long one waits', () => {
  const yaml = `
nodes:
  door: {type: device, endpoint: hall-door/open, to: [away-open]}
  away: {type: device, endpoint: hall-switch/away, to: [away-open]}
  away-open: {type: and, to: {true: [long]}}
  long: {type: held, for: 5m, to: {true: [warn], false: [calm]}}
  warn: {type: control, endpoint: hall-lamp/switch-0, value: on}
  calm: {type: control, endpoint: hall-lamp/switch-0, value: off}
`;
  const told = (from: string, to: string) => {
    assert(yaml.includes(from));
    return [...toldOtherwise(automationOf(yaml), automationOf(yaml.replace(from, to)))].sort();
  };
  assertEquals(told('5m', '10m'), []);
  assertEquals(told('value: on', 'value: toggle'), ['warn']);
  assertEquals(told('type: and', 'type: or'), ['away-open', 'calm', 'long', 'warn']);
  assertEquals(told('hall-switch/away', 'hall-switch/night'), ['away', 'away-open', 'calm', 'long', 'warn']);
  assertEquals(told('to: {true: [long]}', 'to: {false: [long]}'), ['calm', 'long', 'warn']);
  assertEquals(told('away, to: [away-open]', 'away, to: []'), ['away-open', 'calm', 'long', 'warn']);
});

Deno.test('engine: a wait a press began outlives an older reading of another sensor', async () => {
  const yaml = `
nodes:
  motion: {type: device, endpoint: hall-sensor/motion, to: [linger]}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}
  linger: {type: timer, off-after: 5m, to: {false: [lamp-off]}}
  lamp-off: {type: control, endpoint: hall-lamp/switch-0, value: off}
`;
  const press = (run: ReturnType<typeof engineOf>) => {
    run.reading('hall-sensor/motion', false);
    run.clock.advance(20 * MIN);
    run.reading('porch-button/input-0', 'single', { event: true });
  };
  const waiting = await restartedAfter(yaml, MIN, press, { 'hall-sensor/motion': [false, 21 * MIN] });
  assertEquals(waiting.acts, []);
  waiting.clock.advance(4 * MIN);
  await waiting.engine.idle();
  assertEquals([waiting.acts, waiting.late()], [['off > hall-lamp/switch-0'], []]);
  const late = await restartedAfter(yaml, 5.5 * MIN, press, { 'hall-sensor/motion': [false, 25.5 * MIN] });
  assertEquals([late.acts, late.late()], [['off > hall-lamp/switch-0'], ['linger']]);
});

Deno.test('engine: a delay or debounce kept over a restart is sent once, with its reading still there', async () => {
  for (const type of ['delay', 'debounce']) {
    const run = await restartedAfter(
      `
nodes:
  in: {type: device, endpoint: a/b, to: [later]}
  later: {type: ${type}, for: 10m, to: [shown]}
  shown: {type: debug}
`,
      MIN,
      ({ reading }) => reading('a/b', 7),
      { 'a/b': [7, MIN] },
    );
    run.clock.advance(20 * MIN);
    assertEquals(run.logs.map((log) => [log.kind, log.value]), [['debug', 7]], type);
  }
});

Deno.test('engine: a reading that came while the engine was stopped switches what it would have, through every node that sends only changes', async () => {
  const lamp = 'lamp: {type: control, endpoint: hall-lamp/switch-0}';
  const other = 'other: {type: device, endpoint: c/d, to: [node]}';
  const cases: [string, Value, Value, string][] = [
    [`node: {type: compare, is: true, to: [lamp]}`, false, true, 'on'],
    [`node: {type: compare, above: 20, to: [lamp]}`, 21, 19, 'off'],
    [`node: {type: not, to: [lamp]}`, true, false, 'on'],
    [`node: {type: and, to: [lamp]}, ${other}`, false, true, 'on'],
    [`node: {type: and, to: [lamp]}, ${other}`, true, false, 'off'],
    [`node: {type: or, to: [lamp]}`, false, true, 'on'],
    [`node: {type: timer, off-after: 5m, to: [lamp]}`, false, true, 'on'],
    [`node: {type: timer, off-after: 5s, to: [lamp]}`, true, false, 'off'],
    [`node: {type: held, for: 5s, to: [lamp]}`, false, true, 'on'],
    [`node: {type: held, for: 5s, to: [lamp]}`, true, false, 'off'],
    [`node: {type: aggregate, fn: any, to: [lamp]}`, false, true, 'on'],
    [`node: {type: compare, is: true, to: [then]}, then: {type: not, to: [lamp]}`, true, false, 'on'],
  ];
  for (const [nodes, before, after, want] of cases) {
    const yaml = `nodes: {in: {type: device, endpoint: a/b, to: [node]}, ${nodes}, ${lamp}}`;
    const run = (ago: number) =>
      restartedAfter(
        yaml,
        5 * MIN,
        ({ reading, clock }) => {
          reading('c/d', true);
          reading('a/b', before);
          clock.advance(MIN);
        },
        { 'c/d': [true, 6 * MIN], 'a/b': [after, ago] },
        [['a/b', after, ago]],
      );
    const recent = await run(10 * SEC);
    assertEquals(recent.acts, [`${want} > hall-lamp/switch-0`], nodes);
    recent.reading('a/b', after);
    recent.clock.advance(10 * SEC);
    await recent.engine.idle();
    assertEquals(recent.acts.length, 1, `${nodes}: the same reading again is no change`);

    const old = await run(3 * MIN);
    old.reading('a/b', after);
    old.clock.advance(10 * SEC);
    await old.engine.idle();
    assertEquals(old.acts, [], `${nodes}: one said more than a minute before is only its state`);
  }
});

Deno.test('engine: motion that began, or ended, while the engine was stopped switches the lamp', async () => {
  const yaml = MOTION_LIGHT.replace('off-after: 5m', 'off-after: 1m').replace('{true: [dark-and-moving], false', '{out: [dark-and-moving], false');
  const start = (moving: boolean, down: number, missed: [Value, number][]) =>
    restartedAfter(yaml, down, (run) => {
      run.reading('hall-sensor/illuminance', 10);
      run.reading('hall-sensor/motion', false);
      run.clock.advance(10 * MIN);
      if (moving) run.reading('hall-sensor/motion', true);
    }, {
      'hall-sensor/illuminance': [10, down + 10 * MIN],
      'hall-sensor/motion': missed.at(-1)!,
      'hall-lamp/switch-0': [moving ? 'on' : 'off', down],
    }, missed.map(([value, ago]): [string, Value, number] => ['hall-sensor/motion', value, ago]));

  assertEquals((await start(false, 2 * MIN, [[true, 10 * SEC]])).acts, ['on > hall-lamp/switch-0'], 'it began');
  assertEquals((await start(false, 5 * MIN, [[true, 3 * MIN]])).acts, [], 'it began long ago');

  const ended = await start(true, 2 * MIN, [[false, 90 * SEC]]);
  assertEquals([ended.acts, ended.late()], [['off > hall-lamp/switch-0'], ['linger']], 'it ended, and the minute after it ran out half a minute ago');
  assertEquals((await start(true, 5 * MIN, [[false, 150 * SEC]])).acts, [], 'the minute after it ran out long ago');

  const ending = await start(true, 2 * MIN, [[false, 30 * SEC]]);
  assertEquals(ending.acts, []);
  ending.clock.advance(30 * SEC);
  await ending.engine.idle();
  assertEquals([ending.acts, ending.late()], [['off > hall-lamp/switch-0'], []], 'a minute after it ended');

  const again = await start(true, 2 * MIN, [[false, 50 * SEC], [true, 40 * SEC]]);
  again.clock.advance(10 * MIN);
  await again.engine.idle();
  assertEquals(again.acts, [], 'it ended and began again: the lamp stays on');
});

Deno.test('engine: stopped again before it heard what had come, it still knows what it had sent', async () => {
  const yaml = `nodes: {in: {type: device, endpoint: a/b, to: [node]}, node: {type: compare, is: true, to: [lamp]}, lamp: {type: control, endpoint: hall-lamp/switch-0}}`;
  const run = await restartedAfter(yaml, 5 * MIN, ({ reading }) => reading('a/b', false), { 'a/b': [true, 10 * SEC] });
  assertEquals([run.engine.status().node.value, run.engine.sent()], [true, { node: false }]);
  run.clock.advance(MIN);
  run.reading('a/b', true);
  await run.engine.idle();
  assertEquals([run.acts, run.engine.sent()], [[], { node: true }], 'once it hears what is said after its start, it goes by the readings it started from');
});

Deno.test('engine: a window that opened while the engine was stopped is not caught up', async () => {
  const yaml = `nodes: {night: {type: between, from: "06:05", until: "07:00", to: [lamp]}, lamp: {type: control, endpoint: hall-lamp/switch-0}}`;
  const run = await restartedAfter(yaml, 10 * MIN, ({ engine, clock }) => engine.tick(clock.now), {});
  run.engine.tick(run.clock.now);
  await run.engine.idle();
  assertEquals([run.acts, run.engine.status().night.value], [[], true]);
});

Deno.test('events: a type is matched word by word, * one word and # any number', () => {
  const cases: [string, string, boolean][] = [
    ['pipeline.instance.completed', 'pipeline.instance.completed', true],
    ['pipeline.instance.completed', 'pipeline.instance.failed', false],
    ['pipeline.instance.*', 'pipeline.instance.failed', true],
    ['pipeline.*', 'pipeline.instance.failed', false],
    ['pipeline.#', 'pipeline.instance.failed', true],
    ['pipeline.#', 'pipeline', true],
    ['#.failed', 'pipeline.step.failed', true],
    ['#', 'media.metadata.extracted', true],
    ['media.*.extracted', 'media.metadata.extracted', true],
    ['media.*.extracted', 'media.extracted', false],
  ];
  for (const [pattern, type, want] of cases) assertEquals(eventMatches(pattern, type), want, `${pattern} ${type}`);
});

Deno.test('engine: an event in sends the path its event is about, filtered by type, folder and data; an event out raises one', async () => {
  const { engine, acts, logs } = engineOf(`
nodes:
  done: {type: event-in, event: pipeline.instance.*, under: /home/anna/Photos/, with: pipeline=place-upkeep, to: [say, raise, about-it]}
  say: {type: debug}
  raise: {type: event-out, event: automation.upkeep.done}
  about-it: {type: event-out, event: automation.upkeep.seen, subject: '\${value}/..', to: [said]}
  said: {type: debug}
  number: {type: button, value: 3, to: [nowhere]}
  nowhere: {type: event-out, event: automation.nowhere}
`);
  assertEquals(readsOf(engine.automation).events, ['pipeline.instance.*']);
  assertEquals(readsOf(engine.automation).raises.sort(), ['automation.nowhere', 'automation.upkeep.done', 'automation.upkeep.seen']);
  const data = { pipeline: 'place-upkeep', instance: '/var/pipelines/instances/x' };
  engine.handleEvent({ type: 'pipeline.instance.completed', subject: '/home/anna/Photos/a.jpg', data, at: 0 });
  engine.handleEvent({ type: 'pipeline.step.completed', subject: '/home/anna/Photos/b.jpg', data, at: 0 });
  engine.handleEvent({ type: 'pipeline.instance.completed', subject: '/home/anna/Photosynthesis/c.jpg', data, at: 0 });
  engine.handleEvent({ type: 'pipeline.instance.failed', subject: '/home/anna/Photos/d.jpg', data: { pipeline: 'other' }, at: 0 });
  engine.handleEvent({ type: 'pipeline.instance.failed', subject: '/home/anna/Photos/e.jpg', data, at: 0 }, { quiet: true });
  await engine.idle();
  assertEquals(acts, [
    'automation.upkeep.done about /home/anna/Photos/a.jpg {"value":"/home/anna/Photos/a.jpg","topic":"pipeline.instance.completed","automation":"test"}',
    'automation.upkeep.seen about /home/anna/Photos/a.jpg/.. {"value":"/home/anna/Photos/a.jpg","topic":"pipeline.instance.completed","automation":"test"}',
  ]);
  assertEquals(engine.status().say.value, '/home/anna/Photos/e.jpg', 'a quiet event moves state and raises nothing');
  assertEquals(engine.status().said.value, '/home/anna/Photos/a.jpg/..');

  engine.press('number');
  await engine.idle();
  assertEquals(engine.status().nowhere.problem?.includes('which is no path'), true, 'an event is about a node');
  assertEquals(logs.at(-1)?.kind, 'error');
});

Deno.test('engine: links between automations, online, and errors that are kept on the node', async () => {
  const { engine, acts, links, logs } = engineOf(`
nodes:
  plug: {type: online, device: hall-plug, to: {false: [gone]}}
  gone: {type: link-out, name: plug-gone}
  heard: {type: link-in, name: plug-back, to: [fail]}
  fail: {type: shell, run: exit 1}
`);
  engine.handle({ device: 'hall-plug', online: true, at: 0 });
  engine.handle({ device: 'hall-plug', online: false, at: 0 });
  engine.handle({ device: 'hall-plug', online: false, at: 0 });
  assertEquals(links, [{ name: 'plug-gone', value: false }]);

  const failing = new AutomationEngine('failing', automationOf('nodes: {heard: {type: link-in, name: x, to: [fail]}, fail: {type: shell, run: exit 1}}'), {
    schedule: () => () => {},
    now: () => 0,
    localTime: () => ({ day: '2026-11-09', minute: 0, weekday: 0 }),
    act: () => Promise.reject(new Error('exit 1 failed (1)')),
    log: (entry) => logs.push(entry),
  });
  failing.link('x', { value: 1, topic: 'x', at: 0, hops: 0 });
  await failing.idle();
  assertEquals(failing.status().fail.problem, 'exit 1 failed (1)');
  assertEquals(logs.at(-1)?.kind, 'error');
  assertEquals(acts, []);
  failing.stop();
  failing.link('x', { value: 1, topic: 'x', at: 0, hops: 70 });
});

const INBOX = `
nodes:
  scan: {type: file, folder: /home/anna/inbox/, match: '*.pdf', to: [show]}
  show: {type: debug}
`;

Deno.test('graphs: a file node takes a whole folder path, without a slash at its end', () => {
  assertEquals(automationOf(INBOX).nodes.get('scan')?.config.folder, '/home/anna/inbox');
  for (const folder of ['inbox', '/home/anna/../bo', '/home//anna']) {
    assertEquals(problemsOf(`nodes: {scan: {type: file, folder: '${folder}'}}`)[0].message.startsWith('folder takes a folder'), true, folder);
  }
});

Deno.test('engine: a file is sent once written in full, if its name matches, and not once gone', () => {
  const { engine, clock, logs } = engineOf(INBOX);
  const sent = () => logs.filter((log) => log.kind === 'debug').map((log) => log.value);
  const file = (path: string, change: 'came' | 'written' | 'gone', options: { empty?: boolean; folder?: string } = {}) =>
    engine.file({ folder: options.folder ?? '/home/anna/inbox', path, change, ...(options.empty ? { empty: true } : {}), at: clock.now });

  file('/home/anna/inbox/a.pdf', 'came', { empty: true });
  clock.advance(5000);
  assertEquals(sent(), [], 'not while it is empty');
  file('/home/anna/inbox/a.pdf', 'written');
  clock.advance(1000);
  file('/home/anna/inbox/a.pdf', 'written');
  clock.advance(1999);
  assertEquals(sent(), [], 'not while it is written to');
  clock.advance(1);
  assertEquals(sent(), ['/home/anna/inbox/a.pdf']);
  assertEquals(logs.at(-1)?.topic, '/home/anna/inbox');

  file('/home/anna/inbox/a.pdf', 'written');
  file('/home/anna/inbox/notes.txt', 'came');
  file('/home/anna/inbox/B.PDF', 'came');
  file('/home/anna/other/c.pdf', 'came', { folder: '/home/anna/other' });
  file('/home/anna/inbox/gone.pdf', 'came');
  file('/home/anna/inbox/gone.pdf', 'gone');
  clock.advance(5000);
  assertEquals(sent(), ['/home/anna/inbox/a.pdf', '/home/anna/inbox/B.PDF'], 'a change, another name, another folder and a file gone are not sent');

  const changes = engineOf(INBOX.replace("match: '*.pdf'", 'changes: true'));
  changes.engine.file({ folder: '/home/anna/inbox', path: '/home/anna/inbox/notes.txt', change: 'written', at: changes.clock.now });
  changes.clock.advance(5000);
  assertEquals(changes.logs.map((log) => log.value), ['/home/anna/inbox/notes.txt'], 'with changes, a file written again is sent');
  changes.engine.file({ folder: '/home/anna/inbox', path: '/home/anna/inbox/late.txt', change: 'came', at: changes.clock.now });
  changes.engine.stop();
  changes.clock.advance(5000);
  assertEquals(changes.logs.length, 1, 'nothing is sent once stopped');
});

/** A lamp switched off five minutes after the last of `nodes` says false to `linger`. */
const offAfter = (nodes: string) => `
nodes:
  ${nodes}
  linger: {type: timer, off-after: 5m, to: {false: [lamp-off]}}
  lamp-off: {type: control, endpoint: hall-lamp/switch-0, value: off}
`;

Deno.test('engine: a timer given another sensor does not carry out its wait when that one says true, however long it has', async () => {
  const hall = offAfter('motion: {type: device, endpoint: hall-sensor/motion, to: [linger]}');
  const shed = offAfter('motion: {type: device, endpoint: shed-sensor/motion, to: [linger]}');
  const compared = offAfter('motion: {type: device, endpoint: shed-sensor/motion, to: [there]}\n  there: {type: compare, is: true, to: [linger]}');
  const both = (hallTo: string, shedTo: string) =>
    offAfter(
      `motion: {type: device, endpoint: hall-sensor/motion, to: [${hallTo}]}\n  shed: {type: device, endpoint: shed-sensor/motion, to: [${shedTo}]}\n  seen: {type: debug}`,
    );
  // Motion ended in the hall a minute before the change.
  const ended = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('hall-sensor/motion', true);
    reading('hall-sensor/motion', false);
    clock.advance(MIN);
  };
  const off = ['off > hall-lamp/switch-0'];
  const changes: Record<string, [string, string]> = {
    'another endpoint': [hall, shed],
    'another endpoint through a compare': [hall, compared],
    'a shorter wait too': [hall, shed.replace('5m', '3m')],
    'a sensor that was wired elsewhere': [both('linger', 'seen'), both('seen', 'linger')],
  };
  for (const [what, [yaml, next]] of Object.entries(changes)) {
    for (const there of [true, false]) {
      const readings: Record<string, [Value, number]> = { 'hall-sensor/motion': [false, MIN], 'shed-sensor/motion': [there, 60 * MIN] };
      const edited = await editedAfter(yaml, next, ended, readings);
      const stopped = await changedWhileStopped(yaml, next, 0, ended, readings);
      for (const [how, run] of Object.entries({ edited, stopped })) {
        assertEquals(await run.after(MIN), [], `${what}, ${how}`);
        assertEquals(await run.after(20 * MIN), there ? [] : off, `${what}, ${how}, the shed says ${there}`);
        assertEquals(run.engine.status().linger.value, there, `${what}, ${how}`);
        run.reading('shed-sensor/motion', true);
        run.reading('shed-sensor/motion', false);
        assertEquals((await run.after(5 * MIN)).length, there ? 1 : 2, `${what}, ${how}: it goes by the new sensor`);
      }
    }
  }
});

Deno.test('engine: a timer given another sensor waits on when only an unchanged one, or half an answer, says true', async () => {
  const pressed = (run: ReturnType<typeof engineOf>) => {
    run.clock.advance(MIN);
    run.reading('porch-button/input-0', 'single', { event: true });
    run.clock.advance(MIN);
  };
  const off = ['off > hall-lamp/switch-0'];
  const beside = (second: string) =>
    offAfter(`motion: {type: device, endpoint: hall-sensor/motion, to: [linger]}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}
  second: {type: device, endpoint: ${second}, to: [linger]}`);
  const unchanged = await editedAfter(beside('yard-sensor/motion'), beside('shed-sensor/motion'), pressed, {
    'hall-sensor/motion': [true, 60 * MIN],
    'shed-sensor/motion': [false, 50 * MIN],
  });
  assertEquals(await unchanged.after(20 * MIN), off, 'the hall sensor said true before the press');

  // Not both closed: true until the second door has had its reading, and only its true is wired.
  const doors = (second: string) =>
    offAfter(`first: {type: device, endpoint: hall-door/closed, to: [closed]}
  second: {type: device, endpoint: ${second}, to: [closed]}
  closed: {type: and, to: [open]}
  open: {type: not, to: {true: [linger]}}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}`);
  const half = await editedAfter(doors('yard-door/closed'), doors('shed-door/closed'), pressed, {
    'hall-door/closed': [true, 60 * MIN],
    'shed-door/closed': [true, 50 * MIN],
  });
  assertEquals(await half.after(20 * MIN), off, 'both doors are closed');

  // What passes everything on has said true and then false.
  const passed = (first: string) =>
    offAfter(`first: {type: device, endpoint: ${first}, to: [pass]}
  second: {type: device, endpoint: yard-sensor/motion, to: [pass]}
  pass: {type: math, expression: value, to: [linger]}
  motion: {type: device, endpoint: hall-sensor/motion, to: [linger]}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}`);
  const takenBack = await editedAfter(passed('porch-sensor/motion'), passed('shed-sensor/motion'), pressed, {
    'shed-sensor/motion': [true, 60 * MIN],
    'yard-sensor/motion': [false, 30 * MIN],
    'hall-sensor/motion': [true, 21 * MIN],
  });
  assertEquals(await takenBack.after(20 * MIN), off, 'the last word of what changed is false');
});

Deno.test('engine: a timer given another sensor hears what that one says through a delay, debounce or throttle', async () => {
  const through = (endpoint: string, wires: string) => offAfter(`motion: {type: device, endpoint: ${endpoint}, to: [wait]}\n  ${wires}`);
  const ways: Record<string, string> = {
    'a delay': 'wait: {type: delay, for: 10s, to: [linger]}',
    'a debounce': 'wait: {type: debounce, for: 10s, to: [linger]}',
    'a throttle': 'wait: {type: throttle, for: 10s, to: [linger]}',
    'two delays': 'wait: {type: delay, for: 10s, to: [again]}\n  again: {type: delay, for: 20s, to: [linger]}',
    'a delay and a throttle': 'wait: {type: delay, for: 10s, to: [again]}\n  again: {type: throttle, for: 20s, to: [linger]}',
    'a delay and a compare': 'wait: {type: delay, for: 10s, to: [there]}\n  there: {type: compare, is: true, to: [linger]}',
    'a delay between two nots': 'wait: {type: not, to: [still]}\n  still: {type: delay, for: 10s, to: [there]}\n  there: {type: not, to: [linger]}',
    'a delay and a held': 'wait: {type: delay, for: 10s, to: [a-while]}\n  a-while: {type: held, for: 1m, to: [linger]}',
  };
  // Motion ended in the hall a minute and a half before the change.
  const ended = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('hall-sensor/motion', true);
    clock.advance(2 * MIN);
    reading('hall-sensor/motion', false);
    clock.advance(1.5 * MIN);
  };
  const off = ['off > hall-lamp/switch-0'];
  for (const [what, wires] of Object.entries(ways)) {
    for (const there of [true, false]) {
      const readings: Record<string, [Value, number]> = { 'hall-sensor/motion': [false, 1.5 * MIN], 'shed-sensor/motion': [there, 60 * MIN] };
      const [yaml, next] = [through('hall-sensor/motion', wires), through('shed-sensor/motion', wires)];
      const edited = await editedAfter(yaml, next, ended, readings);
      const stopped = await changedWhileStopped(yaml, next, 0, ended, readings);
      for (const [how, run] of Object.entries({ edited, stopped })) {
        assertEquals(await run.after(20 * MIN), there ? [] : off, `${what}, ${how}, the shed says ${there}`);
        run.reading('shed-sensor/motion', true);
        await run.after(5 * MIN);
        run.reading('shed-sensor/motion', false);
        assertEquals((await run.after(6 * MIN)).length, there ? 1 : 2, `${what}, ${how}: it goes by the new sensor`);
      }
    }
  }
});

Deno.test('engine: a timer given another sensor waits on when a delay before it has yet to pass a true on, or has passed a later false on', async () => {
  const pressed = (run: ReturnType<typeof engineOf>) => {
    run.clock.advance(MIN);
    run.reading('porch-button/input-0', 'single', { event: true });
    run.clock.advance(MIN);
  };
  const off = ['off > hall-lamp/switch-0'];
  const beside = (first: string, wait: string) =>
    offAfter(`first: {type: device, endpoint: ${first}, to: [wait]}
  second: {type: device, endpoint: yard-sensor/motion, to: [pass]}
  wait: {type: delay, for: ${wait}, to: [pass]}
  pass: {type: math, expression: value, to: [linger]}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}`);
  const run = (wait: string, shed: [Value, number], yard: [Value, number]) =>
    editedAfter(beside('porch-sensor/motion', wait), beside('shed-sensor/motion', wait), pressed, { 'shed-sensor/motion': shed, 'yard-sensor/motion': yard });

  assertEquals(await (await run('30m', [true, 20 * MIN], [false, 50 * MIN])).after(9 * MIN), off, 'the delay has ten minutes left');
  assertEquals(await (await run('1m', [true, 60 * MIN], [false, 30 * MIN])).after(20 * MIN), off, 'false was passed on last');
  // Said before the false, and passed on after it.
  assertEquals(await (await run('30m', [true, 40 * MIN], [false, 20 * MIN])).after(20 * MIN), [], 'the delay passed its true on last');

  // Only what is open is wired on, and both doors are closed: open until the second one had its reading.
  const doors = (second: string) =>
    offAfter(`first: {type: device, endpoint: hall-door/closed, to: [closed]}
  second: {type: device, endpoint: ${second}, to: [closed]}
  closed: {type: and, to: [open]}
  open: {type: not, to: {true: [wait]}}
  wait: {type: delay, for: 10s, to: [linger]}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}`);
  const half = await editedAfter(doors('yard-door/closed'), doors('shed-door/closed'), pressed, {
    'hall-door/closed': [true, 60 * MIN],
    'shed-door/closed': [true, 50 * MIN],
  });
  assertEquals(await half.after(20 * MIN), off, 'half an answer');
});

/** What an endpoint says, by the minutes before a change; `event` for a press. */
type Reading = [endpoint: string, value: Value, ago: number, event?: true];

/** The automation `yaml` told `past`, and then changed to `next`. */
const changedAfter = (yaml: string, next: string, past: Reading[]) =>
  editedAfter(yaml, next, ({ clock, reading }) => {
    const start = clock.now;
    const since = Math.max(...past.map(([, , ago]) => ago));
    for (const [endpoint, value, ago, event] of past) {
      clock.advance(start + (since - ago) * MIN - clock.now);
      reading(endpoint, value, { event });
    }
    clock.advance(start + since * MIN - clock.now);
  }, Object.fromEntries(past.filter(([, , , event]) => !event).map(([endpoint, value, ago]) => [endpoint, [value, ago * MIN]])));

Deno.test('engine: a timer after changed waits goes by what they passed on last, and hears what comes next', async () => {
  const off = ['off > hall-lamp/switch-0'];
  // One of two says true, the other said false later: it waits from that, as passed on.
  const straight = offAfter('one: {type: device, endpoint: hall-sensor/motion, to: [linger]}\n  two: {type: device, endpoint: stairs-sensor/motion, to: [linger]}');
  for (const wait of ['delay', 'debounce']) {
    const waits = offAfter(`one: {type: device, endpoint: hall-sensor/motion, to: [wait-one]}
  two: {type: device, endpoint: stairs-sensor/motion, to: [wait-two]}
  wait-one: {type: ${wait}, for: 30s, to: [linger]}
  wait-two: {type: ${wait}, for: 30s, to: [linger]}`);
    const run = await changedAfter(straight, waits, [['hall-sensor/motion', true, 60], ['stairs-sensor/motion', true, 59], ['stairs-sensor/motion', false, 2]]);
    assertEquals((await run.after(3.4 * MIN)).length, 0, wait);
    assertEquals(await run.after(0.2 * MIN), off, wait);
  }

  // The first thermometer says warm again, which the unchanged debounce was told long ago.
  const warm = (sensor: string) =>
    offAfter(`one: {type: device, endpoint: hall-sensor/temperature, to: [one-warm]}
  two: {type: device, endpoint: yard-sensor/temperature, to: [two-warm]}
  one-warm: {type: compare, above: 20, to: [settled]}
  two-warm: {type: compare, above: 20, to: [settled]}
  settled: {type: debounce, for: 10s, to: [either]}
  motion: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: delay, for: 10s, to: [either]}
  either: {type: math, expression: value, to: [linger]}`);
  const repeated = await changedAfter(warm('hall-sensor/motion'), warm('shed-sensor/motion'), [
    ['shed-sensor/motion', false, 60],
    ['hall-sensor/motion', false, 59],
    ['hall-sensor/temperature', 25, 58],
    ['yard-sensor/temperature', 25, 57],
    ['yard-sensor/temperature', 15, 2],
    ['hall-sensor/temperature', 25.1, 1],
  ]);
  assertEquals(await repeated.after(4 * MIN), off, 'a repeated reading is no news');

  // An unchanged throttle has sent the last reading already.
  const throttled = (sensor: string) =>
    offAfter(`stairs: {type: device, endpoint: stairs-sensor/motion, to: [seldom]}
  seldom: {type: throttle, for: 2m, to: [linger]}
  motion: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: delay, for: 10s, to: [linger]}`);
  const sent = await changedAfter(throttled('hall-sensor/motion'), throttled('shed-sensor/motion'), [
    ['shed-sensor/motion', true, 60],
    ['stairs-sensor/motion', true, 50],
    ['stairs-sensor/motion', false, 3],
  ]);
  assertEquals((await sent.after(1.9 * MIN)).length, 0);
  assertEquals(await sent.after(0.2 * MIN), off, 'five minutes from when it was sent');

  // The delay passed on a false after the hall's true: the next true is a change.
  const joined = (sensor: string) =>
    offAfter(`motion: {type: device, endpoint: hall-sensor/motion, to: [there]}
  second: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: delay, for: 10s, to: [there]}
  there: {type: compare, is: true, to: [linger]}`);
  const again = await changedAfter(joined('yard-sensor/motion'), joined('shed-sensor/motion'), [
    ['yard-sensor/motion', true, 60],
    ['shed-sensor/motion', true, 59],
    ['hall-sensor/motion', true, 30],
    ['shed-sensor/motion', false, 4],
    ['yard-sensor/motion', false, 2],
  ]);
  await again.after(MIN);
  again.reading('hall-sensor/motion', true);
  assertEquals(await again.after(20 * MIN), [], 'someone is in the hall');
  again.reading('hall-sensor/motion', false);
  assertEquals(await again.after(5 * MIN), off, 'and then no more');
});

Deno.test('engine: a timer after a changed delay keeps a longer wait, or its own where the delay has not ended it', async () => {
  const off = ['off > hall-lamp/switch-0'];
  const past = (stairs: number, press: number): Reading[] => [
    ['shed-sensor/motion', true, 60],
    ['stairs-sensor/motion', false, stairs],
    ['porch-button/input-0', 'single', press, true],
  ];
  const beside = (sensor: string, stairs = 'linger') =>
    offAfter(`motion: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: delay, for: 10s, to: [linger]}
  stairs: {type: device, endpoint: stairs-sensor/motion, to: [${stairs}]}
  later: {type: delay, for: 20s, to: [linger]}
  press: {type: device, endpoint: porch-button/input-0, to: [linger]}`);
  const pressed = await changedAfter(beside('hall-sensor/motion'), beside('shed-sensor/motion'), past(3, 1));
  assertEquals((await pressed.after(3.9 * MIN)).length, 0, 'five minutes from the press');
  assertEquals(await pressed.after(0.2 * MIN), off);
  const gone = await changedAfter(beside('hall-sensor/motion', 'later'), beside('shed-sensor/motion', 'later'), past(20, 1));
  assertEquals(await gone.after(4.1 * MIN), off, 'the stairs said false last, and long ago');

  // Either said false by the hall alone: it would take the shed's false for no change.
  const either = (sensor: string) =>
    offAfter(`motion: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: delay, for: 10s, to: [there]}
  hall: {type: device, endpoint: hall-sensor/motion, to: [there]}
  there: {type: compare, is: true, to: [linger]}`);
  const joined = await changedAfter(either('yard-sensor/motion'), either('shed-sensor/motion'), [
    ['hall-sensor/motion', false, 60],
    ['shed-sensor/motion', true, 50],
    ['yard-sensor/motion', true, 40],
    ['yard-sensor/motion', false, 1],
  ]);
  assertEquals(await joined.after(5 * MIN), off, 'the lamp still goes off');

  // The unchanged throttle has yet to send the stairs' true.
  const seldom = (sensor: string) =>
    offAfter(`motion: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: delay, for: 10s, to: [pass]}
  stairs: {type: device, endpoint: stairs-sensor/motion, to: [seldom]}
  seldom: {type: throttle, for: 20m, to: [pass]}
  pass: {type: math, expression: value, to: [linger]}`);
  const held = await changedAfter(seldom('hall-sensor/motion'), seldom('shed-sensor/motion'), [
    ['shed-sensor/motion', false, 60],
    ['stairs-sensor/motion', false, 3],
    ['stairs-sensor/motion', true, 1],
  ]);
  assertEquals(await held.after(3 * MIN), off, 'five minutes from the false it sent');
});

Deno.test('engine: started again or changed again, a timer still goes by what a changed delay had passed on', async () => {
  const off = ['off > hall-lamp/switch-0'];
  for (const wait of ['delay', 'debounce']) {
    const beside = (sensor: string, minutes = 5) =>
      offAfter(`motion: {type: device, endpoint: ${sensor}, to: [wait]}
  wait: {type: ${wait}, for: 10s, to: [linger]}
  stairs: {type: device, endpoint: stairs-sensor/motion, to: [linger]}`).replace('off-after: 5m', `off-after: ${minutes}m`);
    for (const [next, minutes] of [[beside('shed-sensor/motion'), 5], [beside('shed-sensor/motion', 6), 6]] as const) {
      for (const stairs of [10, 3]) {
        const shed = stairs === 10 ? 8 : 1;
        const first = await changedAfter(beside('hall-sensor/motion'), beside('shed-sensor/motion'), [
          ['stairs-sensor/motion', false, stairs],
          ['shed-sensor/motion', true, shed],
          ['hall-sensor/motion', true, 0.8],
          ['hall-sensor/motion', false, 0.5],
        ]);
        await first.after(MIN);
        const kept = first.engine.handOver(automationOf(next));
        first.engine.stop();
        const run = engineOf(next, { clock: first.clock });
        const at = (ago: number) => run.clock.now - ago * MIN;
        run.engine.prime({
          values: new Map([['stairs-sensor/motion', { value: false, at: at(stairs + 1) }], ['shed-sensor/motion', { value: true, at: at(shed + 1) }]]),
        }, { ...kept, maxLateMs: MIN });
        run.engine.caughtUp();
        run.clock.advance(10 * MIN);
        await run.engine.idle();
        const what = `${wait}, ${minutes} min, the stairs ${stairs} min ago`;
        assertEquals(run.acts, [], what);
        run.reading('shed-sensor/motion', false);
        run.clock.advance((minutes + 0.2) * MIN);
        await run.engine.idle();
        assertEquals(run.acts, off, what);
      }
    }
  }
});

/** What `yaml` switches the lamp to from `before` on, by the minute since then: left alone, started again, or with its lamp changed there; `after` goes on. */
const threeWays = async (
  yaml: string,
  before: (run: ReturnType<typeof engineOf>) => void,
  readings: Record<string, [Value, number]>,
  after: (run: ReturnType<typeof engineOf>) => Promise<void>,
) => {
  const alone = engineOf(yaml);
  before(alone);
  await alone.engine.idle();
  const restarted = await restartedAfter(yaml, 0, before, readings);
  const edited = await editedAfter(yaml, yaml.replace('hall-lamp', 'porch-lamp'), before, readings);
  const switched: Record<string, string[]> = {};
  for (const [how, run] of Object.entries({ alone, restarted, edited })) {
    run.acts.length = 0;
    const from = run.clock.now;
    const acts: string[] = switched[how] = [];
    const push = run.acts.push.bind(run.acts);
    run.acts.push = (...each) => {
      acts.push(...each.map((act) => `${act.split(' ')[0]}@${(run.clock.now - from) / MIN}`));
      return push(...each);
    };
    await after(run);
    await run.engine.idle();
  }
  return switched;
};
const allThree = (acts: string[]) => ({ alone: acts, restarted: acts, edited: acts });
/** Say it, and let what it sets going be done before the clock moves. */
const says = async (run: ReturnType<typeof engineOf>, endpoint: string, value: Value) => {
  run.reading(endpoint, value);
  await run.engine.idle();
};
const step = async (run: ReturnType<typeof engineOf>, minutes: number) => {
  for (let minute = 0; minute < minutes; minute++) {
    run.clock.advance(MIN);
    await run.engine.idle();
  }
};

const SELDOM = lampAfter('node: {type: throttle, for: 10m, to: [lamp]}');

Deno.test('engine: the time of a throttle counts from when it last sent, over a restart and an edit', async () => {
  // Sent at 0, stopped at 8 with nothing to send: told at 9, it goes on at 10.
  const sent = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('a/b', 1);
    clock.advance(8 * MIN);
  };
  const readings: Record<string, [Value, number]> = { 'a/b': [1, 8 * MIN] };
  const soon = await threeWays(SELDOM, sent, readings, async (run) => {
    await step(run, 1);
    await says(run, 'a/b', 2);
    await step(run, 20);
  });
  assertEquals(soon, allThree(['2@2']));

  // Told at 11, it goes on at once.
  const later = await threeWays(SELDOM, sent, readings, async (run) => {
    await step(run, 3);
    await says(run, 'a/b', 2);
    await says(run, 'a/b', 3);
    await step(run, 20);
  });
  assertEquals(later, allThree(['2@3', '3@13']));

  // Stopped with 2 waiting: sent at 10, from when the next ten minutes count.
  const waiting = await threeWays(
    SELDOM,
    (run) => {
      sent(run);
      run.reading('a/b', 2);
    },
    { 'a/b': [2, 0] },
    async (run) => {
      await step(run, 5);
      await says(run, 'a/b', 3);
      await step(run, 20);
    },
  );
  assertEquals(waiting, allThree(['2@2', '3@12']));
});

Deno.test('engine: a throttle told something new while the engine was stopped sends it when it would have, or at the start', async () => {
  const sent = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('a/b', 1);
    clock.advance(5 * MIN);
  };
  const inside = await restartedAfter(SELDOM, MIN, sent, { 'a/b': [2, 30 * SEC] }, [['a/b', 2, 30 * SEC]]);
  inside.clock.advance(4 * MIN - SEC);
  await inside.engine.idle();
  assertEquals(inside.acts, []);
  inside.clock.advance(20 * MIN);
  await inside.engine.idle();
  assertEquals(inside.acts, ['2 > hall-lamp/switch-0'], 'at the end of the ten minutes, once');

  const over = await restartedAfter(SELDOM, 6 * MIN, sent, { 'a/b': [2, 30 * SEC] }, [['a/b', 2, 30 * SEC]]);
  assertEquals(over.acts, ['2 > hall-lamp/switch-0'], 'the ten minutes were over');
  over.clock.advance(20 * MIN);
  await over.engine.idle();
  assertEquals(over.acts.length, 1, 'once');

  // Older than a minute: the nodes after it know of it, and nothing is switched.
  const old = await restartedAfter(SELDOM, 30 * MIN, sent, { 'a/b': [2, 9 * MIN] }, [['a/b', 2, 9 * MIN]]);
  assertEquals([old.acts, old.engine.status().node.value], [[], 2]);
  old.reading('a/b', 3);
  await old.engine.idle();
  assertEquals(old.acts, [], 'nine of its ten minutes are over');
  old.clock.advance(MIN);
  await old.engine.idle();
  assertEquals(old.acts, ['3 > hall-lamp/switch-0']);
});

Deno.test('engine: a throttle given another time, or another sensor, keeps when it last sent', async () => {
  const sent = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('a/b', 1);
    clock.advance(4 * MIN);
    reading('a/b', 2);
    clock.advance(MIN);
  };
  for (const [wait, left] of [['20m', 15], ['7m', 2], ['3m', 0]] as const) {
    const run = await editedAfter(SELDOM, SELDOM.replace('10m', wait), sent, { 'a/b': [2, MIN] });
    if (left) assertEquals(await run.after(left * MIN - SEC), [], wait);
    assertEquals(await run.after(left ? SEC : 0), ['2 > hall-lamp/switch-0'], wait);
    assertEquals((await run.after(60 * MIN)).length, 1, `${wait}: once`);
  }

  const other = await editedAfter(SELDOM, SELDOM.replace('a/b', 'c/d'), ({ reading, clock }) => {
    reading('a/b', 1);
    clock.advance(5 * MIN);
  }, { 'c/d': [7, 60 * MIN] });
  other.reading('c/d', 8);
  assertEquals(await other.after(5 * MIN - SEC), []);
  assertEquals(await other.after(SEC), ['8 > hall-lamp/switch-0']);
});

Deno.test('engine: what a node that waits had sent on is known to the nodes after it over a restart and an edit, while it waits again too', async () => {
  const joined = (wait: string, join: string) => `
nodes:
  in: {type: device, endpoint: a/b, to: [wait]}
  wait: ${wait.replace('}', ', to: [join]}')}
  dark: {type: device, endpoint: c/d, to: [join]}
  join: ${join}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  const and = '{type: and, to: {true: [lamp]}}';
  const once = (last: Value) => ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('c/d', false);
    reading('a/b', true);
    clock.advance(60 * MIN);
    reading('a/b', last);
    clock.advance(2 * MIN);
  };
  // True was sent on an hour ago, and false waits: it is dark before that is over.
  for (const wait of ['{type: delay, for: 10m}', '{type: debounce, for: 10m}', '{type: timer, off-after: 10m}']) {
    const switched = await threeWays(joined(wait, and), once(false), { 'a/b': [false, 2 * MIN], 'c/d': [false, 62 * MIN] }, async (run) => {
      await says(run, 'c/d', true);
      await step(run, 20);
    });
    assertEquals(switched, allThree(['on@0']), wait);
  }
  // A throttle that sent false, and to which true came just after.
  const seldom = await threeWays(
    joined('{type: throttle, for: 10m}', and),
    (run) => {
      once(false)(run);
      run.reading('a/b', true);
    },
    { 'a/b': [true, 0], 'c/d': [false, 62 * MIN] },
    async (run) => {
      await says(run, 'c/d', true);
      await step(run, 20);
    },
  );
  assertEquals(seldom, allThree(['on@8']));
  // A held that has said false, and waits to say true, is one of those that must all be true.
  const all = await threeWays(
    joined('{type: held, for: 10m}', '{type: aggregate, fn: all, to: [lamp]}'),
    ({ reading, clock }) => {
      reading('a/b', false);
      reading('c/d', false);
      clock.advance(60 * MIN);
      reading('a/b', true);
      clock.advance(2 * MIN);
    },
    { 'a/b': [true, 2 * MIN], 'c/d': [false, 62 * MIN] },
    async (run) => {
      await says(run, 'c/d', true);
      await step(run, 20);
    },
  );
  assertEquals(all, allThree(['on@8']));
});

Deno.test('engine: a wait after a node that waits counts from when that one sent, over a restart and an edit', async () => {
  for (const first of ['{type: held, for: 10m, to: [long]}', '{type: throttle, for: 5m, to: [long]}']) {
    const yaml = lampAfter(`node: {type: compare, is: true, to: [wait]}\n  wait: ${first}\n  long: {type: held, for: 30m, to: [lamp]}`);
    const switched = await threeWays(
      yaml,
      ({ reading, clock }) => {
        reading('a/b', true);
        clock.advance(4 * MIN);
        reading('a/b', true);
        clock.advance(16 * MIN);
      },
      { 'a/b': [true, 16 * MIN] },
      (run) => step(run, 60),
    );
    assertEquals(switched, allThree([first.includes('held') ? 'on@20' : 'on@10']), first);
  }
});

Deno.test('engine: a press that waits in a delay is still a press after a restart', async () => {
  const yaml = `
nodes:
  press: {type: device, endpoint: a/b, to: [later]}
  later: {type: delay, for: 5m, to: [linger]}
  linger: {type: timer, off-after: 5m, to: [lamp]}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  for (const minutes of [2, 7, 20]) {
    const pressed = await threeWays(
      yaml,
      ({ reading, clock }) => {
        reading('a/b', true, { event: true });
        clock.advance(minutes * MIN);
      },
      {},
      (run) => step(run, 20),
    );
    assertEquals(pressed, allThree([...(minutes < 5 ? ['on@3'] : []), ...(minutes < 10 ? [`off@${10 - minutes}`] : [])]), `${minutes}`);
  }
});

Deno.test('engine: started again twice, it still knows what had been sent on, and when', async () => {
  const run = await restartedAfter(SELDOM, MIN, ({ reading, clock }) => {
    reading('a/b', 1);
    clock.advance(2 * MIN);
  }, { 'a/b': [1, 3 * MIN] });
  assertEquals(run.engine.keeps(), {
    deadlines: [],
    sent: {},
    passed: { node: { value: 1, topic: 'a/b', at: run.clock.now - 3 * MIN } },
    throttled: { node: run.clock.now - 3 * MIN },
  });
});

Deno.test('engine: what an older version kept, without what was sent on, is taken up', async () => {
  const yaml = lampAfter('node: {type: throttle, for: 10m, to: [lamp]}');
  const first = engineOf(yaml);
  first.reading('a/b', 1);
  first.clock.advance(4 * MIN);
  first.reading('a/b', 2);
  const { deadlines, sent } = first.engine.keeps();
  first.engine.stop();
  const run = engineOf(yaml, { clock: first.clock });
  run.clock.advance(MIN);
  run.engine.prime({ values: new Map([['a/b', { value: 2, at: run.clock.now - MIN }]]) }, { deadlines, sent, maxLateMs: MIN });
  run.engine.caughtUp();
  run.clock.advance(5 * MIN);
  await run.engine.idle();
  assertEquals(run.acts, ['2 > hall-lamp/switch-0']);
});

Deno.test('engine: a throttle at its first start goes by the readings there are, and counts its time from them', async () => {
  const run = engineOf(SELDOM);
  run.engine.prime({ values: new Map([['a/b', { value: 1, at: run.clock.now - 4 * MIN }]]) }, { maxLateMs: MIN });
  assertEquals([run.acts, run.engine.status().node.value], [[], 1]);
  run.reading('a/b', 2);
  run.clock.advance(6 * MIN - SEC);
  await run.engine.idle();
  assertEquals(run.acts, []);
  run.clock.advance(SEC);
  await run.engine.idle();
  assertEquals(run.acts, ['2 > hall-lamp/switch-0']);
});

Deno.test('engine: what a delay or throttle waited with that is too late to act is known to the nodes after it', async () => {
  for (const wait of ['delay', 'debounce', 'throttle']) {
    const yaml = `
nodes:
  in: {type: device, endpoint: a/b, to: [high]}
  high: {type: compare, above: 2, to: [wait]}
  wait: {type: ${wait}, for: 10m, to: [both]}
  dark: {type: device, endpoint: c/d, to: [both]}
  both: {type: and, to: {true: [lamp]}}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
    const run = await restartedAfter(yaml, 37 * MIN, ({ reading, clock }) => {
      reading('c/d', false);
      reading('a/b', 0);
      clock.advance(12 * MIN);
      if (wait === 'throttle') reading('a/b', 0);
      reading('a/b', 3);
      if (wait === 'throttle') {
        reading('a/b', 0);
        reading('a/b', 3);
      }
      clock.advance(MIN);
    }, { 'a/b': [3, 38 * MIN], 'c/d': [false, 50 * MIN] });
    assertEquals(run.acts, [], wait);
    run.reading('c/d', true);
    await run.engine.idle();
    assertEquals(run.acts, ['on > hall-lamp/switch-0'], wait);
  }
});

Deno.test('engine: a throttle goes by a reading it was primed with that is not handed on again', async () => {
  const yaml = `
nodes:
  in: {type: device, endpoint: a/b, to: [seldom]}
  seldom: {type: throttle, for: 10m, to: [high]}
  high: {type: compare, above: 2, to: [both]}
  dark: {type: device, endpoint: c/d, to: [both]}
  both: {type: and, to: {true: [lamp]}}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  const sent = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('c/d', true);
    reading('a/b', 1);
    clock.advance(5 * MIN);
  };
  // Within its time: it waits for the end of that.
  const inside = await restartedAfter(yaml, MIN, sent, { 'a/b': [5, 30 * SEC], 'c/d': [true, 6 * MIN] });
  assertEquals(inside.acts, []);
  inside.clock.advance(4 * MIN);
  await inside.engine.idle();
  assertEquals(inside.acts, ['on > hall-lamp/switch-0']);
  // Over for less than a minute: the same, once that minute is.
  const just = await restartedAfter(yaml, 5.5 * MIN, sent, { 'a/b': [5, 5 * MIN], 'c/d': [true, 10.5 * MIN] });
  just.clock.advance(MIN);
  just.reading('c/d', false);
  just.reading('c/d', true);
  await just.engine.idle();
  assertEquals(just.acts, ['on > hall-lamp/switch-0']);
  // After it: the nodes after it know, and nothing is switched for it.
  const over = await restartedAfter(yaml, 30 * MIN, sent, { 'a/b': [5, 20 * MIN], 'c/d': [true, 35 * MIN] });
  assertEquals(over.acts, []);
  over.reading('c/d', false);
  over.reading('c/d', true);
  await over.engine.idle();
  assertEquals(over.acts, ['on > hall-lamp/switch-0']);
});

Deno.test('engine: two old readings of one time of a throttle that is over switch nothing later', async () => {
  const missed: [string, Value, number][] = [['a/b', 3, 13 * MIN], ['a/b', 4, 12 * MIN]];
  const run = await restartedAfter(
    SELDOM,
    15 * MIN,
    ({ reading, clock }) => {
      reading('a/b', 1);
      clock.advance(MIN);
    },
    { 'a/b': [4, 12 * MIN] },
    missed,
  );
  run.clock.advance(30 * MIN);
  await run.engine.idle();
  assertEquals([run.acts, run.engine.status().node.value], [[], 4]);
});

Deno.test('engine: what came long ago while the engine was stopped reaches the nodes after a delay or debounce', async () => {
  for (const wait of ['delay', 'debounce']) {
    const yaml = `
nodes:
  in: {type: device, endpoint: a/b, to: [wait]}
  wait: {type: ${wait}, for: 10m, to: [both]}
  dark: {type: device, endpoint: c/d, to: [both]}
  both: {type: and, to: {true: [lamp]}}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
    const before = ({ reading, clock }: ReturnType<typeof engineOf>) => {
      reading('c/d', false);
      reading('a/b', true);
      clock.advance(5 * MIN);
    };
    const run = await restartedAfter(yaml, 40 * MIN, before, { 'a/b': [false, 30 * MIN], 'c/d': [false, 45 * MIN] }, [['a/b', false, 30 * MIN]]);
    run.reading('c/d', true);
    run.clock.advance(20 * MIN);
    await run.engine.idle();
    assertEquals([run.acts, run.engine.status().wait.value], [[], false], wait);
  }
});

Deno.test('engine: an old reading said again quietly does not replace what a delay, debounce or throttle has sent since', async () => {
  for (const wait of ['delay', 'debounce', 'throttle']) {
    const { engine, clock, acts, reading } = engineOf(`
nodes:
  one: {type: device, endpoint: a/b, to: [wait]}
  two: {type: device, endpoint: c/d, to: [wait]}
  wait: {type: ${wait}, for: 3m, to: [high]}
  high: {type: compare, above: 2, to: [lamp]}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`);
    engine.prime({}, { maxLateMs: MIN });
    const at = clock.now;
    reading('a/b', 4);
    clock.advance(10 * MIN);
    reading('c/d', 0);
    clock.advance(10 * MIN);
    reading('a/b', 4, { at, quiet: true });
    reading('c/d', 0);
    clock.advance(10 * MIN);
    await engine.idle();
    assertEquals(acts, ['on > hall-lamp/switch-0', 'off > hall-lamp/switch-0'], wait);
  }
});

/** The runs of `yaml`'s line, by the second after the start, when `missed` came while it was stopped (`<value>`, seconds before the start). */
const runsAfterMissing = async (yaml: string, before: Value, missed: [Value, number][]) => {
  const run = await restartedAfter(
    yaml,
    20 * MIN,
    ({ reading, clock }) => {
      reading('a/b', before);
      clock.advance(60 * MIN);
    },
    { 'a/b': [missed.at(-1)![0], missed.at(-1)![1] * SEC] },
    missed.map(([value, ago]): [string, Value, number] => ['a/b', value, ago * SEC]),
  );
  return await runsBy(run);
};

/** What is run from now on, as `<value>@<seconds>`. */
const runsBy = async ({ engine, clock, acts }: ReturnType<typeof engineOf>) => {
  const start = clock.now;
  const runs: string[] = [];
  for (let at = 0; at <= 1200; at += 5) {
    clock.advance(start + at * SEC - clock.now);
    await engine.idle();
    runs.push(...acts.splice(0).map((act) => `${act.split(' ')[0]}@${at}`));
  }
  return runs;
};

Deno.test('engine: a delay whose reading came while the engine was stopped sends it once', async () => {
  const delay = 'wait: {type: delay, for: 10m, to: [lamp]}';
  const through: Record<string, string> = {
    compare: `node: {type: compare, is: true, to: [wait]}\n  ${delay}`,
    'compare, on true': `node: {type: compare, is: true, to: {true: [wait]}}\n  ${delay}`,
    'compare, then a set': `node: {type: compare, is: true, to: [set]}\n  set: {type: set, value: on, to: [wait]}\n  ${delay}`,
    aggregate: `node: {type: aggregate, fn: any, to: [wait]}\n  ${delay}`,
  };
  for (const [what, nodes] of Object.entries(through)) {
    const yaml = lampAfter(nodes);
    assertEquals(await runsAfterMissing(yaml, false, [[true, 10]]), ['on@590'], what);
    assertEquals(await runsAfterMissing(yaml, false, [[true, 20], [true, 10]]), ['on@580'], `${what}: it goes by the first that said so`);
    assertEquals(await runsAfterMissing(yaml, false, [[true, 300]]), ['on@300'], `${what}: too old to act, and still to be waited with`);
    assertEquals(await runsAfterMissing(yaml, false, [[true, 900], [true, 300]]), [], `${what}: it was over while the engine was stopped`);
  }
  const alone = lampAfter('node: {type: delay, for: 10m, to: [lamp]}');
  assertEquals(await runsAfterMissing(alone, false, [[true, 10]]), ['on@590']);
  assertEquals(await runsAfterMissing(alone, false, [[true, 20], [true, 10]]), ['on@580', 'on@590'], 'right after the sensor, each reading');
  assertEquals(await runsAfterMissing(lampAfter(through.compare), true, [[true, 30], [false, 20], [true, 10]]), ['off@580', 'on@590']);
  // What a held or timer sends on is said later than the reading it goes by.
  const held = lampAfter(`node: {type: held, for: 5s, to: [wait]}\n  ${delay}`);
  assertEquals(await runsAfterMissing(held, false, [[true, 10]]), ['on@600']);
  assertEquals(
    await runsAfterMissing(lampAfter(through.compare.replace('delay', 'debounce')), false, [[true, 300], [true, 90]]),
    ['on@300'],
    'a debounce goes by the first too',
  );
});

Deno.test('engine: a delay after a node that joins several, one of which spoke while the engine was stopped, sends once', async () => {
  const yaml = `
nodes:
  one: {type: device, endpoint: a/b, to: [node]}
  two: {type: device, endpoint: c/d, to: [node]}
  night: {type: between, from: "05:00", until: "23:00", to: [node]}
  node: {type: and, to: [wait]}
  wait: {type: delay, for: 10m, to: [lamp]}
  lamp: {type: control, endpoint: hall-lamp/switch-0}
`;
  const run = await restartedAfter(
    yaml,
    5 * MIN,
    ({ reading, engine, clock }) => {
      engine.tick(clock.now);
      reading('c/d', true);
      reading('a/b', false);
      clock.advance(60 * MIN);
    },
    { 'c/d': [true, 65 * MIN], 'a/b': [true, 10 * SEC] },
    [['a/b', true, 10 * SEC]],
  );
  assertEquals(await runsBy(run), ['on@590']);
});

Deno.test('engine: a delay that priming began is carried out when the queue does not hand its reading on, and not before that is known', async () => {
  for (const nodes of ['node: {type: compare, is: true, to: [wait]}\n  wait: {type: delay, for: 15s, to: [lamp]}', 'node: {type: delay, for: 15s, to: [lamp]}']) {
    const start = (kept: Parameters<AutomationEngine['prime']>[1], clock: FakeClock, ago: number) => {
      const run = engineOf(lampAfter(nodes), { clock });
      run.engine.prime({ values: new Map([['a/b', { value: true, at: clock.now - ago }]]) }, { ...kept, maxLateMs: MIN });
      return run;
    };
    const first = engineOf(lampAfter(nodes));
    first.engine.prime({}, { maxLateMs: MIN });
    first.engine.caughtUp();
    first.reading('a/b', false);
    first.clock.advance(MIN);
    await first.engine.idle();
    const kept = first.engine.keeps();
    first.engine.stop();
    const at = first.clock.now;
    const clockAt = (ms: number) => Object.assign(new FakeClock(), { now: at + ms });

    // Said at 0, started at 10 s, when the queue takes 20 s to come to it.
    const slow = start(kept, clockAt(10 * SEC), 10 * SEC);
    slow.clock.advance(20 * SEC);
    await slow.engine.idle();
    assertEquals([slow.acts, slow.engine.pending().length], [[], 1], 'it waits for what the queue has');
    slow.reading('a/b', true, { at });
    slow.engine.caughtUp();
    assertEquals(await runsBy(slow), ['on@0'], nodes);

    const lost = start(kept, clockAt(10 * SEC), 10 * SEC);
    lost.clock.advance(20 * SEC);
    lost.engine.caughtUp();
    assertEquals(await runsBy(lost), ['on@0'], 'it was heard already, just before EiN was killed');
    assertEquals(lost.logs.filter((log) => log.kind === 'late').length, 1);

    // Stopped again before it heard the reading: too old to act by then, where the wait is not.
    for (const [stopped, handed] of [[5, true], [5, false], [60, true]] as const) {
      const again = start(kept, clockAt(10 * SEC), 10 * SEC);
      again.clock.advance(2 * SEC);
      const waits = JSON.parse(JSON.stringify(again.engine.keeps()));
      again.engine.stop();
      const third = start(waits, clockAt((12 + stopped) * SEC), (12 + stopped) * SEC);
      if (handed) third.reading('a/b', true, { at, quiet: stopped === 60 });
      third.engine.caughtUp();
      assertEquals(await runsBy(third), ['on@0'], `${nodes}, stopped again for ${stopped} s, ${handed ? '' : 'not '}handed on`);
    }
  }
});

Deno.test('engine: a delay that priming began and that is kept gives way once the sensor has repeated its reading', async () => {
  const yaml = lampAfter('node: {type: delay, for: 10m, to: [lamp]}');
  const missed = ({ reading, clock }: ReturnType<typeof engineOf>) => {
    reading('a/b', false);
    clock.advance(60 * MIN);
  };
  // Said 20 s before a start that heard nothing from its queue, and again 5 s before the next one.
  const first = await restartedAfter(yaml, MIN, missed, { 'a/b': [true, 20 * SEC] });
  first.clock.advance(20 * SEC);
  const kept = first.engine.keeps();
  first.engine.stop();
  const run = engineOf(yaml, { clock: first.clock });
  const now = run.clock.now;
  run.engine.prime({ values: new Map([['a/b', { value: true, at: now - 5 * SEC }]]) }, { ...kept, maxLateMs: MIN });
  run.reading('a/b', true, { at: now - 40 * SEC });
  run.reading('a/b', true, { at: now - 5 * SEC });
  run.engine.caughtUp();
  assertEquals(await runsBy(run), ['on@560', 'on@595']);
});

Deno.test('engine: a reading on its way when an automation is changed begins a delay once', async () => {
  for (const nodes of ['node: {type: compare, is: true, to: [wait]}\n  wait: {type: delay, for: 10m, to: [lamp]}', 'node: {type: delay, for: 10m, to: [lamp]}']) {
    const yaml = lampAfter(nodes);
    for (const next of [yaml.replace('hall-lamp', 'porch-lamp'), yaml.replace('10m', '5m'), yaml.replace('is: true', 'is: "on"')]) {
      const run = await editedAfter(yaml, next, ({ reading, clock }) => {
        reading('a/b', false);
        clock.advance(60 * MIN);
      }, { 'a/b': [true, 10 * SEC] });
      run.reading('a/b', true, { at: run.clock.now - 10 * SEC });
      assertEquals(await runsBy(run), [next.includes('5m') ? 'on@290' : 'on@590'], next);
    }
  }
});

Deno.test('engine: a wait that priming began and that ran out before a second start is not ended by what the sensor said later', async () => {
  const yaml = lampAfter('node: {type: compare, is: true, to: [wait]}\n  wait: {type: delay, for: 30s, to: [lamp]}');
  // True 5 s before a start that is stopped again before it hears that; then false, true and a start 65 s after the first.
  const first = await restartedAfter(yaml, MIN, ({ reading, clock }) => {
    reading('a/b', false);
    clock.advance(60 * MIN);
  }, { 'a/b': [true, 5 * SEC] });
  const kept = first.engine.keeps();
  first.engine.stop();
  const clock = Object.assign(new FakeClock(), { now: first.clock.now + 65 * SEC });
  const run = engineOf(yaml, { clock });
  run.engine.prime({ values: new Map([['a/b', { value: true, at: clock.now - 5 * SEC }]]) }, { ...kept, maxLateMs: MIN });
  run.reading('a/b', true, { at: clock.now - 70 * SEC, quiet: true });
  run.reading('a/b', false, { at: clock.now - 20 * SEC });
  run.reading('a/b', true, { at: clock.now - 5 * SEC });
  run.engine.caughtUp();
  assertEquals(await runsBy(run), ['on@0', 'off@10', 'on@25']);
});

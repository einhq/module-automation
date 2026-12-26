/**
 * The automation engine in a booted EiN, on core's webhook devices and this module's virtual ones:
 * an automation a member of the automation group writes runs on a press, as her and no more than she
 * may; it switches a plug by writing its control and runs a line with the value it was sent, never
 * as part of the line; an automation whose owner may not read what it reads, or that others may
 * change, is held back and says why; its own script, a child of its file, runs as its owner and
 * sends its lines on its outputs, and is not run while others may change it; a file coming into a
 * folder is sent once written, and only one its owner may read; a timer runs on over a restart of
 * the service and a move of its node, and one on a device's reading that runs out while the service
 * is stopped is carried out, as is a change a reading brings meanwhile, and a held node waits from the
 * first reading over a restart and does not wait again once it has sent and its automation is changed; what one
 * kept is forgotten when it is turned off or removed, while the service is stopped or it is held back
 * too, but not for being held back as the service starts, nor while a module's folder is away or what
 * an automation runs with cannot be read, and what was said while one could not be started is told to it once
 * it is, over a restart of the service or its being killed too; an event about a node that cannot be read for the moment is heard once it can; one turned on by several commands at once is started once; a module's automation runs and only the
 * administrator turns it off; an event reaches an automation only when its owner may read the node it
 * is about, and only the administrator's raise one; a virtual device goes on as it was when it cannot be
 * set up again for a passing error, and is set up once the devices group can be looked up when it could not as the
 * service started; and the commands say all that.
 */

import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { createTestContext, PATIENCE_MS, type ShellClient } from '@ein/testing';
import type { AutomationCheck, AutomationDetail, AutomationRunStatus, AutomationSetAnswer, AutomationStatus, AutomationSummary } from '@automation/api';

const until = async <T>(what: string, read: () => Promise<T>, check: (value: T) => boolean, timeoutMs = PATIENCE_MS): Promise<T> => {
  const end = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < end) {
    try {
      last = await read();
      if (check(last)) return last;
    } catch {
      // not there yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${what}: still ${JSON.stringify(last)}`);
};

/** A shell word holding `text`, single-quoted. */
const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

const PORCH = `description: The porch button toggles the hall plug and notes the press
nodes:
  press: {type: device, endpoint: porch-button/input-0, is: single, to: [toggle, note]}
  toggle: {type: control, endpoint: hall-plug/switch-0, value: toggle}
  note: {type: shell, run: 'echo "$VALUE" > /home/anna/fired.txt'}
`;

const TIMER = (x: number) =>
  `nodes:
  go: {type: button, to: [linger], pos: [${x}, 0]}
  linger: {type: timer, off-after: 3s, to: {false: [done]}}
  done: {type: shell, run: 'echo done > /home/anna/timer.txt'}
`;

const HEAT = `nodes:
  go: {type: button, value: 21, to: [check]}
  check: {type: script, script: check.sh, outputs: [heat, who], to: {heat: [heat-note], who: [who-note]}}
  heat-note: {type: shell, run: 'echo "$VALUE" > /home/anna/heat.txt'}
  who-note: {type: shell, run: 'echo "$VALUE" > /home/anna/who.txt'}
`;

/** Its own script, made as the editor makes one, and given its lines. */
const CHECK_SH = (lines: string[]) =>
  'mkdir -p -m 755 /etc/automations/heat.yaml/scripts && mknode -t file --tier db -m 755 --as name=check.sh --as mimetype=text/x-shellscript --an size=0 /etc/automations/heat.yaml/scripts/check.sh && printf "%s\\n" ' +
  lines.map(quoted).join(' ') + ' > /etc/automations/heat.yaml/scripts/check.sh';

const NASTY = `nodes:
  go: {type: button, to: [word]}
  word: {type: set, value: "a'; echo pwned > /home/anna/pwned.txt; echo '", to: [note]}
  note: {type: shell, run: 'echo "$VALUE" > /home/anna/value.txt'}
`;

Deno.test({ name: 'automation engine', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const testCtx = createTestContext({ modules: ['automation'], boot: true });
  await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const clients: ShellClient[] = [admin];

  try {
    for (const name of ['anna', 'bo', 'carl']) await admin.execString(`user-create ${name} && user-passwd ${name} --new-password hunter2`);
    await until('the engine', () => admin.execJson<AutomationStatus>('automation-status'), (status) => status.running);
    await admin.execString('group-add-member automation anna && group-add-member devices anna && group-add-member automation bo');
    const signIn = async (username: string) => {
      const client = await testCtx.server.createShellClient({ username, password: 'hunter2' });
      clients.push(client);
      return client;
    };
    const anna = await signIn('anna');
    const bo = await signIn('bo');
    const carl = await signIn('carl');
    // A button whose presses are posted to it, and a plug whose switch holds what is written to it.
    const press = (kind: string) => admin.execString(`echo '{"input-0": "${kind}"}' > /dev/porch-button`);
    const plug = async () => (await anna.execString('tail -n 1 /dev/hall-plug/switch-0')).trim();
    await admin.execString(
      `device-create porch-button --driver webhook --config events=input-0 && device-create hall-plug --driver virtual --config ${quoted('set=switch-0=bool')}`,
    );
    await press('long');
    await admin.execString('echo on > /dev/hall-plug/switch-0');
    await until('the plug', plug, (text) => text.includes('true'));
    await until('the button', () => anna.execString('device-show porch-button'), (text) => text.includes('input-0'));
    const running = (name: string) =>
      until(`${name} running`, () => admin.execJson<AutomationSummary[]>('automations'), (list) => list.some((each) => each.name === name && each.running));

    await t.step('a member makes one from a starting point, a db-tier file only she may change', async () => {
      const made = await anna.execJson<AutomationSetAnswer>('automation-new porch --from button-toggle');
      assertEquals([made.created, made.path], [true, '/etc/automations/porch.yaml']);
      const stat = await admin.execJson<{ props: { uid: number; mode: number; tier?: string } }>('stat /etc/automations/porch.yaml');
      assertEquals([stat.props.mode & 0o777, stat.props.tier], [0o755, 'db']);
      assertEquals((await anna.exec('automation-new porch')).success, false);
    });

    await t.step('one made with its slots set, or tried with --dry-run, is checked first, naming a control she cannot write', async () => {
      const slots = '--from button-toggle --set button=porch-button/input-0 --set lamp=';
      const dry = await anna.execJson<AutomationSetAnswer>(`automation-new porch-lamp ${slots}hall-plug/switch-0 --dry-run`);
      assertEquals([dry.written, dry.problems], [false, []]);
      assertStringIncludes(await anna.execString(`JSON_OUTPUT=0 automation-new porch-lamp ${slots}hall-plug/switch-0 --dry-run`), 'endpoint: hall-plug/switch-0');
      const unwired = quoted(PORCH.replace(', to: [toggle, note]', ', to: [note]'));
      const loose = await anna.execJson<AutomationSetAnswer>(`automation-set porch-lamp --dry-run --yaml ${unwired} || true`);
      assertEquals(loose.problems, [{ node: 'toggle', message: 'nothing sends to it: wire into it what it should act on' }]);
      const wrong = await anna.execJson<AutomationSetAnswer>(`automation-new porch-lamp ${slots}hall-plug/switch-9 --dry-run || true`);
      assertEquals(wrong.problems, [{ message: 'you may not write hall-plug/switch-9, or there is no such control' }]);
      assertEquals((await anna.exec(`automation-new porch-lamp ${slots}hall-plug/switch-9`)).success, false);
      const yaml = quoted(PORCH.replace('hall-plug/switch-0', 'hall-plug/switch-9'));
      const tried = await anna.execJson<AutomationSetAnswer>(`automation-set porch-lamp --dry-run --yaml ${yaml} || true`);
      assertEquals([tried.written, tried.problems], [false, [{ message: 'you may not write hall-plug/switch-9, or there is no such control' }]]);
      assertEquals((await anna.exec('stat /etc/automations/porch-lamp.yaml')).success, false);
      const made = await anna.execJson<AutomationSetAnswer>(`automation-new porch-lamp ${slots}hall-plug/switch-0`);
      assertEquals([made.written, made.problems], [true, []]);
      await anna.execString('rm /etc/automations/porch-lamp.yaml');
    });

    await t.step('one with problems is refused, unless as a draft, and says where they are', async () => {
      const refused = await anna.exec(`automation-set porch --yaml ${quoted('nodes: {a: {type: delay}}')}`);
      assertEquals(refused.success, false);
      const draft = await anna.execJson<AutomationSetAnswer>(`automation-set porch --draft --yaml ${quoted('nodes: {a: {type: delay}}')}`);
      assertEquals([draft.written, draft.problems], [true, [{ node: 'a', message: 'for is needed: for' }]]);
      const broken = await anna.exec(`automation-set porch --draft --yaml ${quoted('nodes: {a: [')}`);
      assertEquals([broken.success, (await anna.execString('cat /etc/automations/porch.yaml')).includes('delay')], [false, true]);
      const listed = await until(
        'held back',
        () => anna.execJson<AutomationSummary[]>('automations'),
        (list) => list.some((each) => each.name === 'porch' && each.problems.length > 0),
      );
      assertEquals(listed.find((each) => each.name === 'porch')?.running, false);
    });

    await t.step('a press runs it as its owner: the plug, which was on, is switched off, and the line gets the value', async () => {
      await anna.execString(`automation-set porch --yaml ${quoted(PORCH)}`);
      await running('porch');
      await press('single');
      await until('the plug off', plug, (text) => text.includes('false'));
      const fired = await until('fired.txt', () => admin.execString('cat /home/anna/fired.txt'), (text) => text.trim() === 'single');
      assertEquals(fired.trim(), 'single');
      const stat = await admin.execJson<{ props: { uid: number } }>('stat /home/anna/fired.txt');
      assertEquals(stat.props.uid, (await admin.execJson<{ uid: number }>('user-info anna')).uid);
      const status = await anna.execJson<AutomationRunStatus>('automation-status porch');
      assertEquals([status.running, status.nodes.press.value], [true, 'single']);
    });

    await t.step('a press of another kind does not', async () => {
      const before = await anna.execString('cat /dev/hall-plug/switch-0');
      await press('long');
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEquals(await anna.execString('cat /dev/hall-plug/switch-0'), before);
    });

    await t.step('a value reaches a line as $VALUE, never as part of it', async () => {
      await anna.execString(`automation-set nasty --yaml ${quoted(NASTY)}`);
      await running('nasty');
      await anna.execString('automation-trigger nasty go');
      const value = await until('value.txt', () => admin.execString('cat /home/anna/value.txt'), (text) => text.includes('pwned'));
      assertEquals(value.trim(), "a'; echo pwned > /home/anna/pwned.txt; echo '");
      assertEquals((await admin.exec('stat /home/anna/pwned.txt')).success, false);
      const log = await until('the run log', () => anna.execString('JSON_OUTPUT=0 log-read /var/logs/automations/nasty'), (text) => text.includes('"action"'));
      assert(log.includes('"node":"note"'));
      assertEquals((await bo.exec('log-read /var/logs/automations/nasty')).success, false, "the run log is its owner's");
    });

    await t.step('a file that comes into her folder is sent once written: one of another name, or one she may not read, is not', async () => {
      await anna.execString('mkdir -p /home/anna/inbox /home/anna/documents');
      await anna.execString('automation-new inbox --from inbox');
      await anna.execString(`automation-set seen --yaml ${quoted('nodes: {seen: {type: file, folder: /home/anna/inbox, to: [shown]}, shown: {type: debug}}')}`);
      await running('inbox');
      await running('seen');
      await admin.execString('echo secret > /home/hidden.pdf && chmod 600 /home/hidden.pdf && mv /home/hidden.pdf /home/anna/inbox/hidden.pdf');
      await anna.execString('echo notes > /home/anna/inbox/notes.txt');
      await anna.execString('echo scanned > /home/anna/inbox/scan.pdf');
      const there = async (path: string) => (await admin.exec(`stat ${path}`)).success;
      await until('scan.pdf filed', () => there('/home/anna/documents/scan.pdf'), Boolean);
      assertEquals([await there('/home/anna/inbox/hidden.pdf'), await there('/home/anna/inbox/notes.txt')], [true, true]);
      const seen = async () =>
        (await anna.execString('JSON_OUTPUT=0 log-read /var/logs/automations/seen')).split('\n').filter((line) => line.includes('"debug"')).map((line) =>
          JSON.parse(line.slice(line.indexOf('{'))).value
        );
      assertEquals(await until('seen', seen, (paths) => paths.includes('/home/anna/inbox/scan.pdf')), ['/home/anna/inbox/notes.txt', '/home/anna/inbox/scan.pdf']);
      const status = await anna.execJson<AutomationRunStatus>('automation-status inbox');
      assertEquals(status.nodes.scan.value, '/home/anna/inbox/scan.pdf');

      await anna.execString('chmod 700 /home/anna/inbox');
      await bo.execString(`automation-set bos-inbox --yaml ${quoted('nodes: {scan: {type: file, folder: /home/anna/inbox}}')}`);
      const list = await until(
        'held back',
        () => bo.execJson<AutomationSummary[]>('automations'),
        (list) => (list.find((each) => each.name === 'bos-inbox')?.problems.length ?? 0) > 0,
      );
      assertEquals(list.find((each) => each.name === 'bos-inbox')?.problems[0].message, 'its owner may not read the folder /home/anna/inbox, or there is none');
    });

    await t.step('a timer runs on over a restart of the service and a move of its node', async () => {
      await anna.execString(`automation-set timer --yaml ${quoted(TIMER(0))}`);
      await running('timer');
      await anna.execString('automation-trigger timer go');
      await anna.execString(`automation-set timer --yaml ${quoted(TIMER(300))}`);
      await admin.execString('service restart automation-engine');
      await until('timer.txt', () => admin.execString('cat /home/anna/timer.txt'), (text) => text.trim() === 'done');
    });

    await t.step("a timer on a device's reading that runs out while the service is stopped is carried out when it starts", async () => {
      await admin.execString('device-create stair-sensor --driver webhook');
      const motion = (value: boolean) => admin.execString(`echo '{"motion": ${value}}' > /dev/stair-sensor`);
      await motion(true);
      const spec = `nodes:
  motion: {type: device, endpoint: stair-sensor/motion, to: [linger]}
  linger: {type: timer, off-after: 5s, to: {false: [done]}}
  done: {type: shell, run: 'echo off >> /home/anna/stair.txt'}
`;
      await until('the reading', () => anna.execString('tail -n 1 /dev/stair-sensor/motion'), (text) => text.includes('true'));
      await anna.execString(`automation-set stair --yaml ${quoted(spec)}`);
      await running('stair');
      await motion(false);
      await until('the wait', () => anna.execJson<AutomationRunStatus>('automation-status stair'), (status) => status.nodes.linger?.due !== undefined);
      await admin.execString('service stop automation-engine');
      await new Promise((resolve) => setTimeout(resolve, 5500));
      await admin.execString('service start automation-engine');
      await until('stair.txt', () => admin.execString('cat /home/anna/stair.txt'), (text) => text.trim() === 'off');
    });

    await t.step("a held node's wait goes on over a restart when a later reading says the same, before the stop or during it", async () => {
      await admin.execString('device-create freezer --driver webhook');
      const reads = (degrees: number) => admin.execString(`echo '{"temperature": ${degrees}}' > /dev/freezer`);
      const status = (name: string) => anna.execJson<AutomationRunStatus>(`automation-status ${name}`);
      const heard = (name: string, degrees: number) => until(`${name} at ${degrees}`, () => status(name), ({ nodes }) => nodes.in.value === degrees);
      const dueOf = async (name: string) => (await until('the wait', () => status(name), ({ nodes }) => nodes.warm?.due !== undefined)).nodes.warm.due;
      const spec = (wait: string) =>
        `nodes:
  in: {type: device, endpoint: freezer/temperature, to: [thawing]}
  thawing: {type: compare, above: -10, to: [warm]}
  warm: {type: held, for: ${wait}, to: {true: [warn]}}
  warn: {type: shell, run: 'echo warm >> /home/anna/freezer.txt'}
`;
      await reads(-20);
      await until('the reading', () => anna.execString('tail -n 1 /dev/freezer/temperature'), (text) => text.includes('-20'));
      for (const [name, wait] of [['freezer-hour', '1h'], ['freezer', '5s']]) {
        await anna.execString(`automation-set ${name} --yaml ${quoted(spec(wait))}`);
        await running(name);
      }
      await reads(-5);
      const due = await dueOf('freezer-hour');
      await reads(-4);
      await heard('freezer-hour', -4);
      await admin.execString('service stop automation-engine');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await reads(-3);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      await admin.execString('service start automation-engine');
      await heard('freezer-hour', -3);
      assertEquals(await dueOf('freezer-hour'), due);
      const log = await until('the log', () => anna.execString('JSON_OUTPUT=0 log-read /var/logs/automations/freezer'), (text) => text.includes('"action"'));
      assertStringIncludes(log, '"late"', 'five seconds after the first reading above the limit, not after the last');
      assertEquals((await admin.execString('cat /home/anna/freezer.txt')).trim(), 'warm');
    });

    await t.step('a throttle goes on from when it last sent over a restart, and the nodes after it know what that was', async () => {
      await admin.execString('device-create cellar --driver webhook');
      const reads = (reading: Record<string, unknown>) => admin.execString(`echo '${JSON.stringify(reading)}' > /dev/cellar`);
      const status = (what: string, done: (nodes: AutomationRunStatus['nodes']) => boolean) =>
        until(what, () => anna.execJson<AutomationRunStatus>('automation-status cellar'), ({ nodes }) => done(nodes));
      await reads({ damp: false, dark: false });
      await until('the reading', () => anna.execString('tail -n 1 /dev/cellar/dark'), (text) => text.includes('false'));
      await anna.execString(`automation-set cellar --yaml ${
        quoted(`nodes:
  damp: {type: device, endpoint: cellar/damp, to: [seldom]}
  seldom: {type: throttle, for: 1h, to: [both]}
  dark: {type: device, endpoint: cellar/dark, to: [both]}
  both: {type: aggregate, fn: count, to: [warn]}
  warn: {type: shell, run: 'echo $VALUE >> /home/anna/cellar.txt'}
`)
      }`);
      await running('cellar');
      await reads({ damp: true });
      const { nodes: { seldom } } = await status('the wait', ({ seldom }) => seldom.due !== undefined);
      await admin.execString('service restart automation-engine');
      const again = await status('the wait again', ({ seldom }) => seldom?.due !== undefined);
      assertEquals([again.nodes.seldom.due, again.nodes.seldom.value, again.nodes.both.value], [seldom.due, false, 0]);
      await reads({ dark: true });
      await until('cellar.txt', () => admin.execString('cat /home/anna/cellar.txt'), (text) => text.trim() === '1');
    });

    await t.step('what a line printed is known to the nodes after it over a restart', async () => {
      const reads = (reading: Record<string, unknown>) => admin.execString(`echo '${JSON.stringify(reading)}' > /dev/cellar`);
      const status = (what: string, done: (nodes: AutomationRunStatus['nodes']) => boolean) =>
        until(what, () => anna.execJson<AutomationRunStatus>('automation-status pump'), ({ nodes }) => done(nodes));
      await reads({ dark: false });
      await anna.execString(`automation-set pump --yaml ${
        quoted(`nodes:
  damp: {type: device, endpoint: cellar/damp, to: [line]}
  line: {type: shell, run: 'echo wet=on', outputs: [wet], to: {wet: [both]}}
  dark: {type: device, endpoint: cellar/dark, to: [both]}
  both: {type: and, to: {true: [warn]}}
  warn: {type: shell, run: 'echo $VALUE >> /home/anna/pump.txt'}
`)
      }`);
      await running('pump');
      await reads({ damp: false });
      await status('the line', ({ line }) => line.outputs?.wet?.value === 'on');
      await admin.execString('service restart automation-engine');
      await status('the line again', ({ line }) => line?.outputs?.wet?.value === 'on');
      await reads({ dark: true });
      await until('pump.txt', () => admin.execString('cat /home/anna/pump.txt'), (text) => text.trim() === 'on');
    });

    await t.step('a held node that has sent does not wait again when its automation is changed', async () => {
      const status = () => anna.execJson<AutomationRunStatus>('automation-status freezer');
      const { spec } = await anna.execJson<AutomationDetail>('automation-show freezer');
      await admin.execString(`echo '{"temperature": -2}' > /dev/freezer`);
      await until('the reading', status, ({ nodes }) => nodes.in.value === -2);
      await anna.execString(
        `automation-set freezer --yaml ${
          quoted(JSON.stringify({ ...spec, nodes: { ...spec!.nodes, told: { type: 'debug' }, warm: { ...spec!.nodes.warm, to: { true: ['warn', 'told'] } } } }))
        }`,
      );
      const { nodes } = await until('the change', status, (each) => each.nodes.told !== undefined);
      assertEquals([nodes.warm.value, nodes.warm.due], [true, undefined]);
    });

    await t.step('a held node that hears another sensor since the service stopped does not go by what it had sent for the old one', async () => {
      await admin.execString('device-create larder --driver webhook');
      await admin.execString(`echo '{"temperature": -1}' > /dev/larder`);
      await until('the reading', () => anna.execString('tail -n 1 /dev/larder/temperature'), (text) => text.includes('-1'));
      const status = () => anna.execJson<AutomationRunStatus>('automation-status freezer');
      const { spec } = await anna.execJson<AutomationDetail>('automation-show freezer');
      const nodes = { ...spec!.nodes, warm: { ...spec!.nodes.warm, for: '1h' } };
      await anna.execString(`automation-set freezer --yaml ${quoted(JSON.stringify({ ...spec, nodes }))}`);
      const kept = async () => JSON.parse(await admin.execString('cat /var/lib/automations/freezer.json'));
      await until('the hour kept', kept, (file) => file.nodes.warm.last === true && file.spec.nodes.warm.for === '1h');
      await admin.execString('service stop automation-engine');
      assert(Date.now() - (await kept()).at < PATIENCE_MS, 'when it stopped');
      await anna.execString(
        `automation-set freezer --yaml ${quoted(JSON.stringify({ ...spec, nodes: { ...nodes, in: { ...spec!.nodes.in, endpoint: 'larder/temperature' } } }))}`,
      );
      await admin.execString('service start automation-engine');
      const after = await until('the larder', status, (each) => each.nodes.in?.value === -1);
      assertEquals([after.nodes.warm.value, after.nodes.warm.due !== undefined], [undefined, true]);
    });

    await t.step('what a delay waits with is dropped when it is given a sensor that says something else, while the service runs or is stopped', async () => {
      await admin.execString('device-create motion --driver webhook');
      const reads = (reading: Record<string, boolean>) => admin.execString(`echo '${JSON.stringify(reading)}' > /dev/motion`);
      const listens = (to: string) =>
        anna.execString(`automation-set passage --yaml ${
          quoted(`nodes:
  motion: {type: device, endpoint: motion/${to}, to: [wait]}
  wait: {type: delay, for: 1h, to: [done]}
  done: {type: debug}
`)
        }`);
      /** What the service keeps, once it listens to `endpoint`: the values that wait. */
      const waits = (endpoint: string, value: boolean) =>
        until(
          `the ${endpoint}'s ${value} alone`,
          async () => JSON.parse(await admin.execString('cat /var/lib/automations/passage.json || echo "{}"')),
          (kept) => kept.spec?.nodes.motion.endpoint === `motion/${endpoint}` && kept.timers.length === 1 && kept.timers[0].message.value === value,
        );
      await reads({ hall: false, shed: true });
      await until('the reading', () => anna.execString('tail -n 1 /dev/motion/shed'), (text) => text.includes('true'));
      await listens('hall');
      await waits('hall', false);
      await listens('shed');
      await waits('shed', true);
      await admin.execString('service stop automation-engine');
      await listens('hall');
      await admin.execString('service start automation-engine');
      await waits('hall', false);
    });

    await t.step('one turned off, removed or made invalid while the service is stopped waits anew once it is back, one held back meanwhile does not', async () => {
      const spec = (wait: string) =>
        `nodes:
  in: {type: device, endpoint: larder/temperature, to: [thawing]}
  thawing: {type: compare, above: -10, to: [warm]}
  warm: {type: held, for: ${wait}, to: {true: [warn]}}
  warn: {type: debug}
`;
      const status = (name: string) => anna.execJson<AutomationRunStatus>(`automation-status ${name}`);
      const set = (name: string, wait: string) => anna.execString(`automation-set ${name} --yaml ${quoted(spec(wait))}`);
      const keeps = async (name: string) => (await admin.exec(`stat /var/lib/${name}.json`)).success;
      const names = ['kept-off', 'kept-gone', 'kept-bad', 'kept-on'];
      const module = '/etc/automations.d/kept/off.yaml';
      for (const name of names) await set(name, '1s');
      await admin.execString(`mkdir -p /etc/automations.d/kept && echo ${quoted(spec('1s'))} > ${module}`);
      for (const name of [...names, 'kept/off']) await running(name);
      const files = [...names.map((name) => `automations/${name}`), 'automations.d/kept/off'];
      for (const file of files) {
        await until(`${file} kept`, async () => JSON.parse(await admin.execString(`cat /var/lib/${file}.json`)), ({ nodes }) => nodes.warm.last === true);
      }

      await admin.execString('service stop automation-engine');
      // One that had sent true sends nothing more, whatever its wait; one that has forgotten that waits the hour.
      for (const name of ['kept-off', 'kept-on']) await set(name, '1h');
      await anna.execString('automation-disable kept-off && rm /etc/automations/kept-gone.yaml');
      await anna.execString(`automation-set kept-bad --draft --yaml ${quoted('nodes: {a: {type: delay}}')}`);
      await admin.execString('automation-disable kept/off');
      const mode = (await admin.execJson<{ props: { mode: number } }>('stat /dev/larder/temperature')).props.mode & 0o777;
      await admin.execString('chmod 600 /dev/larder/temperature');
      await admin.execString('service start automation-engine');
      await until(
        'held back',
        () => admin.execJson<AutomationSummary[]>('automations'),
        (list) => (list.find((each) => each.name === 'kept-on')?.problems.length ?? 0) > 0,
      );
      await until('the others forgotten', () => Promise.all(files.map(keeps)), (each) => each.join() === 'false,false,false,true,false');

      await admin.execString(`chmod ${mode.toString(8)} /dev/larder/temperature`);
      await admin.execString('service restart automation-engine');
      await running('kept-on');
      const { nodes } = await status('kept-on');
      assertEquals([nodes.warm.value, nodes.warm.due], [true, undefined], 'it had sent, and does not wait again');
      await anna.execString('automation-enable kept-off');
      await running('kept-off');
      const back = (await status('kept-off')).nodes.warm;
      assertEquals([back.value, back.due !== undefined], [undefined, true], 'it waits anew');

      await admin.execString('service stop automation-engine');
      await admin.execString('chmod 600 /dev/larder/temperature');
      await admin.execString('service start automation-engine');
      await until(
        'held back again',
        () => admin.execJson<AutomationSummary[]>('automations'),
        (list) => (list.find((each) => each.name === 'kept-on')?.problems.length ?? 0) > 0,
      );
      assertEquals(await keeps('automations/kept-on'), true);
      await anna.execString('automation-disable kept-on');
      await until('forgotten once it is off', () => keeps('automations/kept-on'), (kept) => !kept);
      await admin.execString(
        `chmod ${mode.toString(8)} /dev/larder/temperature && rm /etc/automations/kept-off.yaml /etc/automations/kept-bad.yaml /etc/automations/kept-on.yaml`,
      );
      await admin.execString('rm -r /etc/automations.d/kept');
    });

    await t.step('a reading that comes while the service is stopped switches what it changes when it starts', async () => {
      const motion = (value: boolean) => admin.execString(`echo '{"motion": ${value}}' > /dev/stair-sensor`);
      const spec = `nodes:
  motion: {type: device, endpoint: stair-sensor/motion, to: [moving]}
  moving: {type: compare, is: true, to: [note]}
  note: {type: shell, run: 'echo "$VALUE" >> /home/anna/moving.txt'}
`;
      await anna.execString(`automation-set moving --yaml ${quoted(spec)}`);
      await running('moving');
      await admin.execString('service stop automation-engine');
      await motion(true);
      await until('the reading', () => anna.execString('tail -n 1 /dev/stair-sensor/motion'), (text) => text.includes('true'));
      await admin.execString('service start automation-engine');
      const written = () => admin.execString('cat /home/anna/moving.txt');
      await until('moving.txt', written, (text) => text.trim() === 'on');
      await motion(false);
      await until('moving.txt again', written, (text) => text.trim().split('\n').join() === 'on,off');
    });

    await t.step('one whose owner may not read what it reads is held back, saying why, and runs once she may', async () => {
      const mode = (await admin.execJson<{ props: { mode: number } }>('stat /dev/porch-button/input-0')).props.mode & 0o777;
      await admin.execString('chmod 600 /dev/porch-button/input-0');
      await bo.execString(`automation-set bos --yaml ${quoted('nodes: {press: {type: device, endpoint: porch-button/input-0}}')}`);
      const list = await until(
        'held back',
        () => bo.execJson<AutomationSummary[]>('automations'),
        (list) => (list.find((each) => each.name === 'bos')?.problems.length ?? 0) > 0,
      );
      const bos = list.find((each) => each.name === 'bos')!;
      assertEquals([bos.running, bos.problems[0].message], [false, 'its owner may not read porch-button/input-0, or there is no such endpoint']);
      assertEquals((await bo.exec('automation-status porch')).success, false, "another's nodes are not bo's to see");
      await anna.execString('automation-enable porch');
      const lost = await anna.execJson<AutomationSummary[]>('automations');
      assertEquals(lost.find((each) => each.name === 'porch')?.running, false, 'anna lost the press too, and the check again says so');
      await admin.execString(`chmod ${mode.toString(8)} /dev/porch-button/input-0`);
      await anna.execString('automation-enable porch');
      await running('porch');
    });

    await t.step("a deleted account's is shown with the name it had, and never runs as an account that took the name", async () => {
      await admin.execString(`printf '3999:\\n  username: anna\\n3998:\\n  username: elsewhere\\n' > /etc/former-users.yaml`);
      for (const [name, uid] of [['left', 3999], ['gone', 3998]]) {
        await admin.execString(`automation-set ${name} --yaml ${quoted('nodes: {go: {type: button}}')} && chown ${uid} /etc/automations/${name}.yaml`);
      }
      await admin.execString('automation-enable porch');
      const list = await until(
        'not run',
        () => admin.execJson<AutomationSummary[]>('automations'),
        (list) => ['left', 'gone'].every((name) => (list.find((each) => each.name === name)?.problems.length ?? 0) > 0),
      );
      const shown = (name: string) => list.find((each) => each.name === name)!;
      assertEquals([shown('left').owner, shown('left').running, shown('gone').owner, shown('gone').running], ['anna', false, 'elsewhere', false]);
      await admin.execString('rm /etc/automations/left.yaml /etc/automations/gone.yaml');
    });

    await t.step('one others may change, by its mode or its access list, is not run', async () => {
      await anna.execString(`automation-set shared --yaml ${quoted('nodes: {go: {type: button}}')} && chmod 664 /etc/automations/shared.yaml`);
      await anna.execString(`automation-set listed --yaml ${quoted('nodes: {go: {type: button}}')} && access-set /etc/automations/listed.yaml -m u:bo:rw`);
      const list = await until(
        'held back',
        () => anna.execJson<AutomationSummary[]>('automations'),
        (list) => ['shared', 'listed'].every((name) => (list.find((each) => each.name === name)?.problems.length ?? 0) > 0),
      );
      for (const name of ['shared', 'listed']) assert(list.find((each) => each.name === name)!.problems[0].message.startsWith('others than its owner may change it'));
    });

    await t.step(
      'its own script, a child of its file, runs as its owner with what is wired in, and its lines go on its outputs; one others may change is not run',
      async () => {
        const problem = (name: string) =>
          until(`${name} held back`, () => anna.execJson<AutomationSummary[]>('automations'), (list) => (list.find((each) => each.name === name)?.problems.length ?? 0) > 0)
            .then((list) => list.find((each) => each.name === name)!.problems[0].message);
        await anna.execString(`automation-set heat --yaml ${quoted(HEAT)}`);
        assertEquals(await problem('heat'), 'it has no script check.sh');
        await anna.execString(CHECK_SH(['#!bash', 'echo "heat=$go"', 'echo "who=$(user-whoami)"', 'echo done']));
        await running('heat');
        assertEquals((await anna.execJson<AutomationDetail>('automation-show heat')).scripts, ['check.sh']);
        await anna.execString('automation-trigger heat go');
        assertEquals((await until('heat.txt', () => admin.execString('cat /home/anna/heat.txt'), (text) => text.trim() !== '')).trim(), '21');
        assertEquals((await until('who.txt', () => admin.execString('cat /home/anna/who.txt'), (text) => text.trim() !== '')).trim(), 'anna');
        assertEquals((await anna.execJson<AutomationRunStatus>('automation-status heat')).nodes.check.value, 'done');

        await anna.execString('chmod 775 /etc/automations/heat.yaml/scripts/check.sh');
        assert((await problem('heat')).startsWith('others than its owner may change the script check.sh'));
        await anna.execString('chmod 755 /etc/automations/heat.yaml/scripts/check.sh');
        await running('heat');
        assertEquals((await bo.exec('printf x > /etc/automations/heat.yaml/scripts/check.sh')).success, false, "the script is anna's alone to change");
      },
    );

    await t.step('automation-check says what each node would say now, as the caller reads it', async () => {
      const check = await anna.execJson<AutomationCheck>('automation-check porch');
      assertEquals(check.problems, []);
      assertEquals(check.endpoints.find((each) => each.endpoint === 'hall-plug/switch-0')?.readable, true);
      const show = await anna.execJson<AutomationDetail>('automation-show porch');
      assertEquals([show.owner, show.writable, Object.keys(show.spec?.nodes ?? {})], ['anna', true, ['press', 'toggle', 'note']]);
      assert(show.spec!.nodes.press.pos, 'a node without a place is given one');
    });

    await t.step("a module's automation runs as the administrator, and only the administrator turns it off", async () => {
      await admin.execString(
        `mkdir -p /etc/automations.d/stub && echo ${quoted(TIMER(0).replace('/home/anna/timer.txt', '/home/anna/module.txt'))} > /etc/automations.d/stub/hello.yaml`,
      );
      await running('stub/hello');
      assertEquals((await anna.exec('automation-disable stub/hello')).success, false);
      await admin.execString('automation-disable stub/hello');
      const list = await anna.execJson<AutomationSummary[]>('automations');
      assertEquals(list.find((each) => each.name === 'stub/hello')?.enabled, false);
      await admin.execString('automation-enable stub/hello');
      await running('stub/hello');
    });

    await t.step("a module's automation keeps what it waits for while its folder is away, over a restart too, until its link or its file is gone", async () => {
      const [folder, link, state] = ['/home/admin/stub-automations', '/etc/automations.d/moved', '/var/lib/automations.d/moved/wait.json'];
      await admin.execString(`mkdir -p ${folder} && echo ${quoted(TIMER(0).replace('3s', '1h'))} > ${folder}/wait.yaml && ln -s ${folder} ${link}`);
      await running('moved/wait');
      await admin.execString('automation-trigger moved/wait go');
      const due = async () => (await admin.execJson<AutomationRunStatus>('automation-status moved/wait')).nodes.linger?.due;
      const kept = async () => (await admin.exec(`stat ${state}`)).success;
      const reload = () => admin.execString('automation-disable stub/hello && automation-enable stub/hello');
      const waits = await until('the wait', due, (at) => at !== undefined);

      await admin.execString(`mv --no-relink ${folder} ${folder}-away`);
      await reload();
      await admin.execString(`mv --no-relink ${folder}-away ${folder}`);
      assertEquals(await due(), waits, 'it ran on');

      await admin.execString(`mv --no-relink ${folder} ${folder}-away && service restart automation-engine`);
      await until('the engine', () => admin.execJson<AutomationStatus>('automation-status'), (status) => status.running);
      await reload();
      assertEquals(await kept(), true);
      await press('long');
      await until('what is said meanwhile kept too', () => admin.execString(`cat ${state}`), (text) => (JSON.parse(text).told ?? []).length > 0);
      await admin.execString(`mv --no-relink ${folder}-away ${folder}`);
      await reload();
      assertEquals(await due(), waits, 'it took up its wait');

      await admin.execString(`mv ${folder}/wait.yaml ${folder}/wait.txt`);
      await reload();
      assertEquals(await kept(), false, 'the module has it no more');
      await admin.execString(`mv ${folder}/wait.txt ${folder}/wait.yaml`);
      await reload();
      await admin.execString('automation-trigger moved/wait go');
      await until('kept again', kept, Boolean);
      await admin.execString(`rm ${link}`);
      await reload();
      assertEquals(await kept(), false, 'its link is gone');
      await admin.execString(`rm -r ${folder}`);
    });

    await t.step('one whose rights cannot be read for a passing error runs on, or starts later with what it kept', async () => {
      const { vfs } = testCtx.context;
      const spec = (wait: string) =>
        `nodes:
  in: {type: device, endpoint: larder/temperature, to: [seen]}
  seen: {type: debug}
  go: {type: button, to: [linger]}
  linger: {type: timer, off-after: ${wait}, to: {false: [done]}}
  done: {type: debug}
`;
      const [get, children] = [vfs.get.bind(vfs), vfs.children.bind(vfs)];
      /** Do `work` while reading `path` fails, the first `spared` times aside; true when it was read then. */
      const failing = async (path: string, work: () => Promise<unknown>, spared = 0): Promise<boolean> => {
        let reads = 0;
        const fails = (ref: unknown) => ref === path && ++reads > spared;
        vfs.get = ((access, ref, opts) => fails(ref) ? Promise.reject(new Error('connection lost')) : get(access, ref, opts)) as typeof vfs.get;
        vfs.children = ((access, ref, opts) => fails(ref) ? Promise.reject(new Error('connection lost')) : children(access, ref, opts)) as typeof vfs.children;
        try {
          await work();
        } finally {
          Object.assign(vfs, { get, children });
        }
        return reads > spared;
      };
      const due = async () => (await anna.execJson<AutomationRunStatus>('automation-status shaky')).nodes.linger?.due;
      const kept = async () => (await admin.exec('stat /var/lib/automations/shaky.json')).success;
      const shaky = async () => (await admin.execJson<AutomationSummary[]>('automations')).find((each) => each.name === 'shaky')!;
      const recheck = () => admin.execString('automation-enable porch');

      await anna.execString(`automation-set shaky --yaml ${quoted(spec('1h'))}`);
      await running('shaky');
      await anna.execString('automation-trigger shaky go');
      const waits = await until('the wait', due, (at) => at !== undefined);
      await until('kept', kept, Boolean);

      for (const path of ['/dev/larder/temperature', '/etc/users', '/etc/groups', '/etc/groups/devices/users']) {
        assert(await failing(path, recheck), `${path} was read`);
        assertEquals([(await shaky()).running, (await shaky()).problems, await due(), await kept()], [true, [], waits, true], path);
      }

      // A right that is lacking for certain counts, whatever else cannot be read.
      await admin.execString('mkdir -m 755 /home/anna/drop && chown anna /home/anna/drop');
      const lacking = spec('1h') + '  drop: {type: file, folder: /home/anna/drop, to: [seen]}\n';
      await anna.execString(`automation-set lacking --yaml ${quoted(lacking)}`);
      await running('lacking');
      await admin.execString('chmod 700 /home/anna/drop && chown admin /home/anna/drop');
      assert(await failing('/dev/larder/temperature', recheck));
      const lacks = (await admin.execJson<AutomationSummary[]>('automations')).find((each) => each.name === 'lacking')!;
      assertEquals([lacks.running, lacks.problems.map(({ message }) => message)], [false, ['its owner may not read the folder /home/anna/drop, or there is none']]);
      await admin.execString('rm /etc/automations/lacking.yaml && rm -r /home/anna/drop');

      await admin.execString('service stop automation-engine');
      await failing('/dev/larder/temperature', async () => {
        await admin.execString('service start automation-engine');
        const held = await until('not started', shaky, (each) => (each?.problems.length ?? 0) > 0);
        assertEquals([held.running, held.problems[0].message], [false, 'it could not be started, and is tried again: connection lost']);
      });
      assertEquals(await kept(), true);
      await running('shaky');
      assertEquals(await due(), waits, 'it took up its wait by itself');

      // Not one of its rights is told: the one before the change runs on, and says so.
      assert(
        await failing('/dev/larder/temperature', async () => {
          await admin.execString(`printf %s ${quoted(spec('90m'))} > /etc/automations/shaky.yaml`);
          const changed = await until('told', shaky, (each) => each.problems.length > 0);
          assertEquals([changed.running, await due()], [true, waits]);
          assertStringIncludes(changed.problems[0].message, 'it runs as it was before it was changed');
          await admin.execString(`printf %s ${quoted(spec('1h'))} > /etc/automations/shaky.yaml && automation-enable porch`);
        }),
      );
      await until('as it was', shaky, (each) => each.running && each.problems.length === 0);

      // Another's by then, it does not go on as hers.
      assert(
        await failing('/dev/larder/temperature', async () => {
          await admin.execString('chown bo /etc/automations/shaky.yaml');
          await until('stopped', shaky, (each) => !each.running);
          await admin.execString('chown anna /etc/automations/shaky.yaml');
        }),
      );
      await running('shaky');
      assertEquals(await due(), waits, 'hers again, it took up its wait');

      // Its rights are read, and then what it starts from is not: the run before it has ended by then.
      const write = () => admin.execString(`printf %s ${quoted(spec('2h'))} > /etc/automations/shaky.yaml`);
      assert(
        await failing('/dev/larder/temperature', async () => {
          await write();
          await until('stopped', shaky, (each) => !each.running);
        }, 1),
      );
      await running('shaky');
      assertEquals(new Date((await due())!).getTime() - new Date(waits!).getTime(), 3_600_000, 'the same wait, an hour longer');
      await anna.execString('rm /etc/automations/shaky.yaml');
      await until('forgotten once it is gone', kept, (still) => !still);
    });

    for (const { restarts, killed, also } of [{ restarts: 0 }, { restarts: 2, also: 'stops' }, { restarts: 1, killed: true, also: 'is killed' }]) {
      await t.step(
        `what was said while an automation could not be started is told to it once it is${also ? `, also when the service ${also} before that` : ''}`,
        async () => {
          const { vfs } = testCtx.context;
          const reads = (degrees: number) => admin.execString(`echo '{"temperature": ${degrees}}' > /dev/freezer`);
          const status = () => anna.execJson<AutomationRunStatus>('automation-status thaw');
          const due = async (after = 0) => {
            const read = async () => Date.parse((await status()).nodes.warm?.due ?? '');
            return await until('the wait', read, (at) => at > after);
          };
          const stored = async () => JSON.parse(await admin.execString('cat /var/lib/automations/thaw.json')) as { told?: unknown[]; nodes?: Record<string, unknown> };
          await reads(-5);
          await anna.execString(`automation-set thaw --yaml ${
            quoted(`nodes:
  in: {type: device, endpoint: freezer/temperature, to: [thawing]}
  thawing: {type: compare, above: -10, to: [warm]}
  warm: {type: held, for: 1h, to: {true: [warn]}}
  warn: {type: debug}
  press: {type: device, endpoint: porch-button/input-0, is: single, to: [note]}
  note: {type: shell, run: 'echo "$VALUE" >> /home/anna/thaw.txt'}
  seen: {type: event-in, event: example.thaw, to: [note]}
`)
          }`);
          await running('thaw');
          const waits = await due();
          await admin.execString('service stop automation-engine');

          // Its rights are read, and the sensor's latest reading is not.
          const open = vfs.open.bind(vfs);
          let failed = 0;
          vfs.open = ((access, ref, opts) => {
            if (ref !== '/dev/freezer/temperature' || (opts?.mode ?? 'r') !== 'r') return open(access, ref, opts);
            failed++;
            return Promise.reject(new Error('connection lost'));
          }) as typeof vfs.open;
          try {
            await admin.execString('service start automation-engine');
            const thaw = async () => (await admin.execJson<AutomationSummary[]>('automations')).find((each) => each.name === 'thaw')!;
            const notStarted = async () => {
              const held = await until('not started', thaw, (each) => (each?.problems.length ?? 0) > 0);
              assertEquals([held.running, failed > 0], [false, true]);
            };
            await notStarted();
            await reads(-20);
            await reads(-3);
            await press('single');
            await admin.execString(`echo ${quoted(JSON.stringify({ id: crypto.randomUUID(), type: 'example.thaw', subject: '/home/anna', time: Date.now() }))} > /dev/events`);
            for (const name of ['automations', 'automation-events']) {
              await until(
                `the queue ${name} emptied`,
                () => admin.execJson<{ items: unknown[] }>(`queue-peek -n 1 /var/queues/${name}`),
                ({ items }) => items.length === 0,
              );
            }
            for (let restart = 0; restart < restarts; restart++) {
              if (killed) await until('written while the service runs', stored, ({ told }) => told?.length === 4);
              const rewrite = vfs.rewrite;
              // One that is killed writes nothing as it ends.
              if (killed) vfs.rewrite = () => Promise.reject(new Error('killed'));
              try {
                await admin.execString('service stop automation-engine');
              } finally {
                vfs.rewrite = rewrite;
              }
              const { told, nodes } = await stored();
              assertEquals([told?.length, typeof nodes?.warm], [4, 'object'], 'both readings, the press and the event, beside what it kept');
              failed = 0;
              await admin.execString('service start automation-engine');
              await notStarted();
            }
          } finally {
            vfs.open = open;
          }
          await running('thaw');
          assert(await due() > waits, 'it was cold in between, so the wait began again');
          const noted = await until('both noted', () => admin.execString('cat /home/anna/thaw.txt'), (text) => text.trim().split('\n').length === 2);
          assertEquals(noted.trim().split('\n').sort(), ['/home/anna', 'single']);
          await until('its state file has nothing more to tell', stored, ({ told }) => told === undefined);
          await anna.execString('rm /etc/automations/thaw.yaml /home/anna/thaw.txt');
          await until('forgotten', () => admin.exec('stat /var/lib/automations/thaw.json'), ({ success }) => !success);
        },
      );
    }

    await t.step('an event about a node that cannot be read for the moment is heard once it can', async () => {
      const { vfs } = testCtx.context;
      await admin.execString('echo x > /home/anna/late.txt');
      await anna.execString(`automation-set late --yaml ${
        quoted(`nodes:
  seen: {type: event-in, event: example.late, to: [note]}
  note: {type: shell, run: 'echo "$VALUE" >> /home/anna/late-heard.txt'}
`)
      }`);
      await running('late');
      const get = vfs.get.bind(vfs);
      let failed = 0;
      vfs.get = ((access, ref, opts) => {
        if (ref !== '/home/anna/late.txt' || failed) return get(access, ref, opts);
        failed++;
        return Promise.reject(new Error('connection lost'));
      }) as typeof vfs.get;
      try {
        await admin.execString(
          `echo ${quoted(JSON.stringify({ id: crypto.randomUUID(), type: 'example.late', subject: '/home/anna/late.txt', time: Date.now() }))} > /dev/events`,
        );
        const heard = await until('heard', () => admin.execString('cat /home/anna/late-heard.txt'), (text) => text.includes('late.txt'));
        assertEquals([heard.trim(), failed], ['/home/anna/late.txt', 1]);
      } finally {
        vfs.get = get;
      }
      await anna.execString('rm /etc/automations/late.yaml');
    });

    await t.step('an event reaches an automation when its owner may read the node it is about; one an automation raises reaches pipelines, not automations', async () => {
      const keys = () => admin.execJson<{ attrs: { routingKeys: string[] } }>('stat /var/queues/automation-events').then((node) => node.attrs.routingKeys);
      await until('no automation listens, so no event is queued', keys, (list) => list.length === 0);
      await anna.execString(`automation-set heard --yaml ${
        quoted(`nodes:
  seen: {type: event-in, event: example.thing.#, to: [note]}
  done: {type: event-in, event: pipeline.instance.completed}
  note: {type: shell, run: 'echo "$TOPIC $VALUE" >> /home/anna/heard.txt'}
`)
      }`);
      await running('heard');
      await until('the events queue bound', keys, (list) => list.join() === 'system.events,system.pipeline');

      await bo.execString('echo x > /home/bo/secret.txt && chmod 600 /home/bo/secret.txt');
      const raise = (type: string, subject: string) =>
        admin.execString(`echo ${quoted(JSON.stringify({ id: crypto.randomUUID(), type, subject, time: Date.now() }))} > /dev/events`);
      await raise('example.thing.done', '/home/bo/secret.txt');
      await raise('example.other', '/home/anna');
      await raise('example.thing.done', '/home/anna');
      const heard = await until('heard.txt', () => admin.execString('cat /home/anna/heard.txt'), (text) => text.includes('/home/anna'));
      assertEquals(heard.trim().split('\n'), ['example.thing.done /home/anna'], "bo's file is not anna's to hear of, nor another event");

      await admin.execString(`mkqueue -k system.events /home/admin/raised && automation-set raiser --yaml ${
        quoted(`nodes:
  go: {type: button, value: /home/anna, to: [raise]}
  raise: {type: event-out, event: example.thing.raised}
`)
      }`);
      await running('raiser');
      await admin.execString('automation-trigger raiser go');
      const raised = await until(
        'the raised event',
        () => admin.execJson<{ items: { data: { type: string; subject: string; source: string; data: Record<string, string> } }[] }>('queue-peek -n 20 /home/admin/raised'),
        (peek) => peek.items.some((item) => item.data.type === 'example.thing.raised'),
      );
      const event = raised.items.find((item) => item.data.type === 'example.thing.raised')!.data;
      assertEquals([event.subject, event.source, event.data.automation, event.data.value], ['/home/anna', 'automation', 'raiser', '/home/anna']);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEquals((await admin.execString('cat /home/anna/heard.txt')).includes('raised'), false, "an automation's event does not set off another");

      await bo.execString(
        `automation-set bos-raiser --yaml ${quoted('nodes: {go: {type: button, value: /home/bo, to: [raise]}, raise: {type: event-out, event: example.bo}}')}`,
      );
      const list = await until(
        'held back',
        () => bo.execJson<AutomationSummary[]>('automations'),
        (list) => (list.find((each) => each.name === 'bos-raiser')?.problems.length ?? 0) > 0,
      );
      assertEquals(list.find((each) => each.name === 'bos-raiser')!.problems[0].message, 'its owner may not raise events: only the administrator writes /dev/events');
      assertStringIncludes(await bo.execString('automation-check bos-raiser || true'), 'you may not raise events');

      await anna.execString('rm /etc/automations/heard.yaml');
      await until('the events queue unbound', keys, (list) => list.length === 0);
    });

    await t.step('a person turns her own off and on', async () => {
      await anna.execString('automation-disable porch');
      const off = await anna.execJson<AutomationSummary[]>('automations');
      assertEquals(off.find((each) => each.name === 'porch')?.enabled, false);
      assertEquals((await bo.exec('automation-enable porch')).success, false);
      await anna.execString('automation-enable porch');
      await running('porch');
    });

    await t.step('one turned on by several commands at once is started once, also when the service restarts meanwhile', async () => {
      // Many folders to watch, so that starting it takes a while.
      const folders = Array.from({ length: 20 }, (_, index) => `/home/anna/once/${index}`);
      await anna.execString(`mkdir -p ${folders.join(' ')}`);
      const nodes = folders.map((folder, index) => `came-${index}: {type: file, folder: ${folder}, to: [shown]}`);
      await anna.execString(`automation-set once --yaml ${quoted(`nodes: {${nodes.join(', ')}, shown: {type: debug}}`)}`);
      const shown = async () =>
        (await anna.execString('JSON_OUTPUT=0 log-read /var/logs/automations/once')).split('\n').filter((line) => line.includes('"debug"')).map((line) =>
          JSON.parse(line.slice(line.indexOf('{'))).value
        );
      const seen: string[] = [];
      const sentOnce = async (file: string) => {
        await running('once');
        await anna.execString(`echo new > ${folders[0]}/${file}`);
        seen.push(`${folders[0]}/${file}`);
        await until(file, shown, (paths) => paths.includes(seen.at(-1)!));
        // What a second run of it does comes with the first's.
        await new Promise((resolve) => setTimeout(resolve, 500));
        assertEquals(await shown(), seen);
      };
      const enable = () => Array.from({ length: 8 }, () => anna.execString('automation-enable once'));
      // A run that is left behind is not stopped by turning it off, so any of these rounds shows at the end.
      for (let round = 0; round < 8; round++) {
        await anna.execString('automation-disable once');
        await Promise.all(enable());
      }
      await sentOnce('a.txt');
      // The service stopped while they are read, and started again.
      await anna.execString('automation-disable once');
      await Promise.all([...enable(), admin.execString('service restart automation-engine')]);
      await sentOnce('b.txt');
    });

    await t.step('the service restarted while its last run still reads the automations waits for that one to end, and then runs them', async () => {
      const { vfs } = testCtx.context;
      const service = () => admin.execJson<{ status: string; restartCount?: number }>('service-status automation-engine');
      const [reading, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const children = vfs.children.bind(vfs);
      vfs.children = (async (access, ref, opts) => {
        if (ref === '/etc/automations') {
          reading.resolve();
          await held.promise;
        }
        return await children(access, ref, opts);
      }) as typeof vfs.children;
      try {
        await admin.execString(`echo '# read again' >> /etc/automations/porch.yaml`);
        await reading.promise;
        await admin.execString('service restart automation-engine');
        await new Promise((resolve) => setTimeout(resolve, 500));
        assertEquals([(await service()).status, (await service()).restartCount], ['running', 0]);
      } finally {
        Object.assign(vfs, { children });
        held.resolve();
      }
      await until(
        'the new run waited',
        () => admin.execString('cat /var/logs/services/automation-engine/stderr.log'),
        (text) => text.includes('waiting for the run before this one to end'),
      );
      await anna.execString(`automation-set after --yaml ${quoted('nodes: {go: {type: button, to: [note]}, note: {type: shell, run: "echo ran > /home/anna/after.txt"}}')}`);
      await running('after');
      await anna.execString('automation-trigger after go');
      await until('the new run acts', () => anna.execString('cat /home/anna/after.txt'), (text) => text.includes('ran'));
      assertEquals([(await service()).status, (await service()).restartCount], ['running', 0]);
      assertStringIncludes((await admin.exec('automation-engine')).error ?? '', 'already running');
      await anna.execString('rm /etc/automations/after.yaml');
    });

    await t.step('a virtual device averages two sensors, and follows them', async () => {
      await admin.execString('device-create hall-sensor --driver webhook && device-create kitchen-sensor --driver webhook');
      await admin.execString(`echo '{"temperature": 20}' > /dev/hall-sensor && echo '{"temperature": 23}' > /dev/kitchen-sensor`);
      await anna.execString(
        `device-create indoors --driver virtual --class sensor --config ${
          quoted('read=temperature=avg hall-sensor/temperature kitchen-sensor/temperature; warmest=max hall-sensor/temperature kitchen-sensor/temperature')
        } --config ${quoted('set=away=bool; setpoint=number 5..30 0.5 °C')}`,
      );
      const reading = (endpoint: string) => async () => (await anna.execString(`tail -n 1 /dev/indoors/${endpoint}`)).trim();
      await until('the average', reading('temperature'), (text) => text.includes('21.5'));
      await admin.execString(`echo '{"temperature": 26}' > /dev/kitchen-sensor`);
      await until('the average again', reading('temperature'), (text) => text.includes('23'));
      await until('the warmest', reading('warmest'), (text) => text.includes('26'));
      assertEquals((await anna.exec('echo 99 > /dev/indoors/temperature')).success, false, "a worked-out reading is no member's to write");
    });

    await t.step("a virtual device's control holds what is set, and an automation hears it", async () => {
      await anna.execString('echo on > /dev/indoors/away');
      await until('away', async () => (await anna.execString('tail -n 1 /dev/indoors/away')).trim(), (text) => text.includes('true'));
      await anna.execString('echo toggle > /dev/indoors/away');
      await until('back', async () => (await anna.execString('tail -n 1 /dev/indoors/away')).trim(), (text) => text.includes('false'));
      assertEquals((await anna.exec('echo 40 > /dev/indoors/setpoint')).success, false, 'a setpoint keeps to its range');
      await anna.execString(
        `automation-set away --yaml ${
          quoted('nodes: {away: {type: device, endpoint: indoors/away, to: [note]}, note: {type: shell, run: \'echo "$VALUE" > /home/anna/away.txt\'}}')
        }`,
      );
      await running('away');
      await anna.execString('echo on > /dev/indoors/away');
      await until('away.txt', () => admin.execString('cat /home/anna/away.txt'), (text) => text.trim() === 'on');
    });

    await t.step('a virtual device may not read what the devices group may not, nor itself', async () => {
      await admin.execString('chmod 600 /dev/hall-sensor/temperature');
      assertEquals((await anna.exec(`device-create narrowed --driver virtual --config ${quoted('read=t=avg hall-sensor/temperature')}`)).success, false);
      assertEquals((await anna.exec(`device-create loop --driver virtual --config ${quoted('read=t=last loop/t')}`)).success, false);
    });

    await t.step('a virtual device a passing error keeps from being set up again goes on as it was, and one that is refused does not', async () => {
      const { vfs } = testCtx.context;
      const get = vfs.get.bind(vfs);
      const failing = async (path: string, work: () => Promise<unknown>) => {
        let failed = 0;
        vfs.get = ((access, ref, opts) => ref === path ? (failed++, Promise.reject(new Error('connection lost'))) : get(access, ref, opts)) as typeof vfs.get;
        try {
          await work();
        } finally {
          Object.assign(vfs, { get });
        }
        assert(failed > 0, `${path} was read`);
      };
      await admin.execString('device-create attic-sensor --driver webhook && device-create cellar-sensor --driver webhook');
      const report = (device: string, value: number) => admin.execString(`echo '{"temperature": ${value}}' > /dev/${device}`);
      await report('attic-sensor', 10);
      await report('cellar-sensor', 20);
      const average = quoted('read=t=avg attic-sensor/temperature cellar-sensor/temperature');
      await anna.execString(`device-create outer --driver virtual --config ${average}`);
      const online = async () => (await admin.execJson<{ attrs: { online?: boolean } }>('stat /dev/outer')).attrs.online;
      const reading = async () => (await anna.execString('tail -n 1 /dev/outer/t')).trim();
      const again = async () => (await admin.exec(`device-config outer ${average}`)).success;
      await until('the average', reading, (text) => text.includes('15'));
      assertEquals(await online(), true);

      await failing('/dev/cellar-sensor/temperature', async () => {
        assertEquals([await again(), await online()], [false, true]);
        await report('attic-sensor', 30);
        await until('worked out meanwhile', reading, (text) => text.includes('25'));
      });
      assertEquals([await again(), await online()], [true, true]);

      // A source that is lost for certain counts, whatever else cannot be read.
      await admin.execString('chmod 600 /dev/cellar-sensor/temperature');
      await failing('/dev/attic-sensor/temperature', async () => {
        assertEquals([await again(), await online()], [false, false]);
      });
      await admin.execString('chmod 660 /dev/cellar-sensor/temperature');
      assertEquals([await again(), await online()], [true, true]);

      assertEquals([(await admin.exec(`device-config outer ${quoted('read=t=mean attic-sensor/temperature')}`)).success, await online()], [false, false]);

      assertEquals([await again(), await online()], [true, true]);
      const said = 'virtual device outer: could not be set up now, is tried again: the devices group could not be looked up';
      await failing('/etc/groups/devices', async () => {
        await admin.execString('service restart automation-engine');
        await until('the group could not be looked up', () => admin.execString('cat /var/logs/services/automation-engine/stdout.log'), (text) => text.includes(said));
      });
      assertEquals([await again(), await online()], [true, true]);
      await report('attic-sensor', 41);
      await until('worked out again', reading, (text) => text.includes('30.5'));
    });

    await t.step('only the automation group reads and writes automations', async () => {
      assertEquals((await carl.exec('ls /etc/automations')).success, false);
      assertEquals((await carl.exec('automation-new mine')).success, false);
    });
  } finally {
    for (const client of clients) client.close();
    await testCtx.teardown();
  }
});

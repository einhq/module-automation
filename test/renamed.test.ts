/**
 * What a renamed home, and any other folder that is moved, changes in automations: the folders their nodes watch, and nothing else in the
 * file, comments and layout included; an automation held back or running on the old folder runs on the
 * new one, and the shell lines and scripts that name the old home are said, not changed.
 */
import { assertEquals, assertStringIncludes } from '@std/assert';
import { createTestContext, PATIENCE_MS, type ShellClient } from '@ein/testing';
import type { AutomationsMoved, AutomationsRenamed, AutomationStatus, AutomationSummary } from '@automation/api';
import { movePaths } from '../lib/renamed.ts';

Deno.test('movePaths writes over the paths nodes are set to, and nothing else', () => {
  const text = (home: string) =>
    `# Scans from /home/anna/inbox
description: What comes into /home/anna/inbox
nodes:
  scan: {type: file, folder: ${home}/inbox, to: [note]} # was /home/anna/old
  photos: {type: event-in, event: 'media.#', under: "${home}"}
  other: {type: file, folder: /home/annabel/inbox}
  deep: {type: file, folder: /mnt/home/anna}
  note: {type: shell, run: 'mv "$VALUE" /home/anna/documents/ # folder: /home/anna/inbox'}
  raise: {type: event-out, event: a.b, subject: ${home}/inbox}
  word: {type: set, value: /home/anna/inbox}
`;
  assertEquals(movePaths(text('/home/anna'), '/home/anna', '/home/anna.berg'), text('/home/anna.berg'));
  // Where the new name starts with the old one, a second run finds nothing.
  assertEquals(movePaths(text('/home/anna.berg'), '/home/anna', '/home/anna.berg'), text('/home/anna.berg'));
  assertEquals(movePaths('nodes: [', '/home/anna', '/home/bo'), 'nodes: [');
});

Deno.test({ name: 'automations after a rename', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const testCtx = createTestContext({ modules: ['automation'], boot: true });
  await testCtx.setup();
  const admin = await testCtx.server.createShellClient();
  const clients: ShellClient[] = [admin];

  try {
    const signIn = async (username: string): Promise<ShellClient> => {
      const client = await testCtx.server.createShellClient({ username, password: 'hunter2' });
      clients.push(client);
      return client;
    };
    for (const name of ['anna', 'bo']) await admin.execString(`user-create ${name} && user-passwd ${name} --new-password hunter2 && group-add-member automation ${name}`);
    await admin.execString('group-create family --home && group-add-member family bo && mkdir -p /shared');
    for (let tries = 0; !(await admin.execJson<AutomationStatus>('automation-status')).running && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const anna = await signIn('anna');
    const bo = await signIn('bo');
    const summary = async (name: string) => (await admin.execJson<AutomationSummary[]>('automations')).find((each) => each.name === name)!;

    await anna.execString('mkdir -p /home/anna/inbox');
    await anna.execString(`automation-set scans --yaml '# my scans
nodes:
  scan: {type: file, folder: /home/anna/inbox, to: [note]}
  note: {type: shell, run: "echo $VALUE >> /home/anna/seen.txt"}'`);
    await anna.execString(
      `mkdir -p -m 755 /etc/automations/scans.yaml/scripts && mknode -t file --tier db -m 755 --as name=tidy.sh --as mimetype=text/x-shellscript --an size=0 /etc/automations/scans.yaml/scripts/tidy.sh && echo 'ls /home/anna' > /etc/automations/scans.yaml/scripts/tidy.sh`,
    );
    await bo.execString('mkdir -p /groups/family/in');
    await bo.execString(`automation-set shared --yaml 'nodes: {scan: {type: file, folder: /groups/family/in, to: [shown]}, shown: {type: debug}}'`);
    assertEquals((await summary('scans')).running, true);

    await t.step("user-rename has them watch the home's new path, and says what the owner has to change", async () => {
      const shared = await admin.execString('cat /etc/automations/shared.yaml');
      const { followed } = await admin.execJson<{ followed: string[] }>('user-rename anna anna.berg 2> /shared/said.txt');
      assertEquals(followed, ['automation']);
      const text = await admin.execString('cat /etc/automations/scans.yaml');
      for (const part of ['# my scans', 'folder: /home/anna.berg/inbox', '>> /home/anna/seen.txt']) assertStringIncludes(text, part);
      const said = await admin.execString('cat /shared/said.txt');
      assertStringIncludes(said, "the automation scans of anna.berg: its node note still names the old home of 'anna'");
      assertStringIncludes(said, 'the automation scans of anna.berg: its script tidy.sh still names');
      const scans = await summary('scans');
      assertEquals([scans.running, scans.owner, scans.problems], [true, 'anna.berg', []]);
      assertEquals(await admin.execString('cat /etc/automations/shared.yaml'), shared);
    });

    await t.step("group-rename has them watch the group's", async () => {
      assertEquals((await admin.execJson<{ followed: string[] }>('group-rename family bergs')).followed, ['automation']);
      assertStringIncludes(await admin.execString('cat /etc/automations/shared.yaml'), 'folder: /groups/bergs/in');
      assertEquals((await summary('shared')).running, true);
    });

    await t.step('run again it changes nothing and still says what is left; only the administrator runs it', async () => {
      assertEquals(await admin.execJson<AutomationsRenamed>('renamed-automation user anna anna.berg'), {
        automations: [],
        left: [{ automation: 'scans', owner: 'anna.berg', node: 'note' }, { automation: 'scans', owner: 'anna.berg', script: 'tidy.sh' }],
      });
      assertEquals((await bo.exec('renamed-automation group bergs family')).success, false);
      assertStringIncludes((await admin.exec('renamed-automation user anna')).error ?? '', 'the old name and the new one');
    });

    await t.step('a folder that gets another path is watched there, whoever moved it', async () => {
      await admin.execString('mkdir -p /shared/One/files && chmod -R 777 /shared');
      await bo.execString(`automation-set album --yaml '# the album
nodes:
  scan: {type: file, folder: "/shared/One/files", to: [note]} # in /shared/One
  same: {type: event-in, event: "media.#", under: /shared/One}
  note: {type: shell, run: "echo $VALUE >> /shared/seen.txt; ls /shared/One"}'`);
      assertEquals((await summary('album')).running, true);
      await admin.execString('mv /shared/One /shared/Two');
      const until = async (check: () => Promise<boolean>) => {
        for (const end = Date.now() + PATIENCE_MS; Date.now() < end && !(await check());) await new Promise((resolve) => setTimeout(resolve, 50));
      };
      await until(async () => (await admin.execString('cat /etc/automations/album.yaml')).includes('/shared/Two'));
      assertEquals(
        (await admin.execString('cat /etc/automations/album.yaml')).trim(),
        `# the album
nodes:
  scan: {type: file, folder: "/shared/Two/files", to: [note]} # in /shared/One
  same: {type: event-in, event: "media.#", under: /shared/Two}
  note: {type: shell, run: "echo $VALUE >> /shared/seen.txt; ls /shared/One"}`,
      );
      await until(async () => (await summary('album')).running);
      assertEquals((await summary('album')).problems, []);
      // The run that watches the old path runs until the new one starts, so a file may come before that.
      let files = 0;
      await until(async () => {
        await bo.execString(`echo hello > /shared/Two/files/${++files}.txt`);
        return (await admin.exec('[ -e /shared/seen.txt ]')).success;
      });
      assertStringIncludes(await admin.execString('cat /shared/seen.txt'), '/shared/Two/files/');
    });

    await t.step('moved-automation by hand says what still names the old path; a path that leads somewhere is left', async () => {
      const left = [{ automation: 'album', owner: 'bo', node: 'note', path: '/shared/One' }];
      assertEquals(await admin.execJson<AutomationsMoved>('moved-automation /shared/One /shared/Two'), { automations: [], left });
      assertEquals(await admin.execJson<AutomationsMoved>('moved-automation /shared/Two /shared/Three'), { automations: [], left: [] });
      assertEquals((await bo.exec('moved-automation /shared/One /shared/Two')).success, false);
      assertStringIncludes((await admin.exec('moved-automation /shared/One')).error ?? '', 'the old path and the new one');
    });
  } finally {
    for (const client of clients) client.close();
    await testCtx.teardown();
  }
});

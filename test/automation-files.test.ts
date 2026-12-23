/** An automation's file is written whole in one step: a new one is made, and a reader of one written again finds the text before or after. */

import { assertEquals } from '@std/assert';
import { ADMIN_ACCESS, createTestVfs } from '@ein/testing';
import { readText, writeText } from '../lib/automation-files.ts';

Deno.test('an automation read while it is written again says what it said before or says now', async () => {
  const { vfs, dispose } = await createTestVfs();
  try {
    const versions = ['nodes: []\n', 'nodes: []\nenabled: false\n'];
    assertEquals(await writeText(vfs, ADMIN_ACCESS, '/lamp.yaml', versions[0]), true);
    // Readers that start one turn after another, so one of them reads at every point of the write.
    const readAfter = async (turns: number) => {
      for (let turn = 0; turn < turns; turn++) await Promise.resolve();
      return await readText(vfs, ADMIN_ACCESS, '/lamp.yaml');
    };
    const [created, ...seen] = await Promise.all([writeText(vfs, ADMIN_ACCESS, '/lamp.yaml', versions[1]), ...Array.from({ length: 200 }, (_, turns) => readAfter(turns))]);
    assertEquals(created, false);
    assertEquals([...new Set(seen)].sort(), versions);
  } finally {
    await dispose();
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { subscribe, type Subscription, type WatchEvent } from '../index.js';
import { watches } from './inotify.ts';

function fixture(debounceMs = 20) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'watch-stress-'));
  const events: WatchEvent[] = [];
  const errors: Error[] = [];
  let subscription: Subscription | undefined;
  const start = () => {
    subscription = subscribe(
      root,
      (batch) => {
        if (batch.error) errors.push(batch.error);
        events.push(...batch.events);
      },
      { debounceMs, ignore: ['ignored'] },
    );
  };
  const waitFor = async (ready: () => boolean) => {
    const end = performance.now() + 5000;
    while (!ready() && errors.length === 0 && performance.now() < end) await delay(20);
    assert.deepEqual(errors, []);
    assert.ok(ready(), 'Expected changes did not arrive within five seconds');
  };
  return {
    root,
    events,
    start,
    waitFor,
    [Symbol.dispose]() {
      subscription?.unsubscribe();
      rmSync(root, { force: true, recursive: true });
    },
  };
}

await test('rapidly populated directories remain watched after a rename storm', async () => {
  using fixtureTree = fixture();
  const { root, events, start, waitFor } = fixtureTree;
  start();
  const dirs = Array.from({ length: 64 }, (_, i) => path.join(root, String(i)));
  for (const dir of dirs) {
    mkdirSync(path.join(dir, 'child'), { recursive: true });
    writeFileSync(path.join(dir, 'child', 'first'), '1');
  }
  const sawAll = (files: string[]) => {
    const seen = new Set(events.map((event) => event.path));
    return files.every((file) => seen.has(file));
  };
  await waitFor(() => sawAll(dirs.map((dir) => path.join(dir, 'child', 'first'))));
  for (const dir of dirs) {
    let source = dir;
    for (let i = 0; i < 8; i++) {
      const destination = dir + '-' + i.toString();
      renameSync(source, destination);
      source = destination;
    }
  }
  await waitFor(() => sawAll(dirs.map((dir) => dir + '-7')));
  const final = dirs.map((dir) => path.join(dir + '-7', 'child', 'after'));
  for (const file of final) writeFileSync(file, '2');
  await waitFor(() => sawAll(final));
  assert.deepEqual(new Set(events.filter((event) => event.path.endsWith(path.sep + 'after')).map((event) => event.path)), new Set(final));
});

await test('a symlink loop cannot prevent visible events or expose ignored files', async () => {
  using fixtureTree = fixture();
  const { root, events, start, waitFor } = fixtureTree;
  mkdirSync(path.join(root, 'ignored'));
  symlinkSync(root, path.join(root, 'loop'), 'junction');
  start();
  writeFileSync(path.join(root, 'ignored', 'secret'), 'x');
  writeFileSync(path.join(root, 'visible'), 'x');
  await waitFor(() => events.some((event) => event.path === path.join(root, 'visible')));
  assert.ok(events.every((event) => !event.path.includes('secret') && !event.path.includes('loop')));
});

await test('sustained bursts deliver every distinct filename', async () => {
  using fixtureTree = fixture();
  const { root, events, start, waitFor } = fixtureTree;
  start();
  const remaining = new Set<string>();
  for (let burst = 0; burst < 32; burst++) {
    for (let n = 0; n < 128; n++) {
      const file = path.join(root, String(burst * 128 + n));
      remaining.add(file);
      writeFileSync(file, 'data');
    }
    await delay(10);
  }
  await waitFor(() => {
    for (const event of events) remaining.delete(event.path);
    return remaining.size === 0;
  });
});

await test('new folders start capturing changes before the debounce interval ends', async () => {
  using fixtureTree = fixture(500);
  const { root, events, start, waitFor } = fixtureTree;
  start();
  const folder = path.join(root, 'folder');
  mkdirSync(folder);
  await delay(100);
  const file = path.join(folder, 'brief');
  writeFileSync(file, 'a');
  await delay(50);
  unlinkSync(file);
  await waitFor(() => events.some((event) => event.path === file));
});

await test('shared watches neither replay earlier discoveries nor duplicate late arrivals', async () => {
  using fixtureTree = fixture(300);
  const { root, events, start, waitFor } = fixtureTree;
  start();
  const folder = path.join(root, 'folder');
  const first = path.join(folder, 'first');
  const late = path.join(folder, 'late');
  mkdirSync(folder);
  writeFileSync(first, '1');
  await delay(120);
  const second: WatchEvent[] = [];
  using listener = subscribe(root, (batch) => second.push(...batch.events), { ignore: ['ignored'], debounceMs: 300 });
  assert.ok(listener);
  writeFileSync(late, '2');
  await waitFor(() => second.some((event) => event.path === late));
  await delay(400);
  assert.equal(second.filter((event) => event.path === first).length, 0);
  assert.equal(second.filter((event) => event.path === late && event.type === 'create').length, 1);
  assert.equal(events.filter((event) => event.path === late && event.type === 'create').length, 1);
  assert.equal(events.filter((event) => event.path === first && event.type === 'create').length, 1);
  renameSync(folder, path.join(root, 'moved'));
  await waitFor(() => events.some((event) => event.type === 'delete' && event.path === folder));
  assert.equal(events.filter((event) => event.path === folder && event.type === 'delete').length, 1);
});

for (const replace of [true, false]) {
  await test(replace ? 'renaming over an empty directory keeps the destination live' : 'a round-trip rename keeps the source live', async () => {
    using tree = fixture(60);
    const { events } = tree;
    const a = path.join(tree.root, 'a');
    const b = path.join(tree.root, 'b');
    mkdirSync(a);
    if (replace) mkdirSync(b);
    tree.start();
    renameSync(a, b);
    if (!replace) renameSync(b, a);
    await delay(240);
    const destination = replace ? b : a;
    const file = path.join(destination, 'after');
    writeFileSync(file, 'after');
    await delay(240);
    assert.ok(
      events.some((event) => event.path === file),
      JSON.stringify(events),
    );
    if (replace) assert.ok(events.some((event) => event.path === b && event.type === 'create'));
  });
}

for (const move of [true, false]) {
  await test(move ? 'a new subscriber avoids the old renamed root' : 'a new subscriber avoids the removed root', async () => {
    using tree = fixture();
    for (const ignore of [[], ['ignored']]) {
      const root = path.join(tree.root, 'source' + String(ignore.length));
      const moved = root + '-old';
      mkdirSync(root);
      const opts = { ignore, debounceMs: 20 };
      using original = subscribe(
        root,
        () => {
          /* Keep the old group alive. */
        },
        opts,
      );
      assert.ok(original);
      if (move) renameSync(root, moved);
      else rmSync(root, { recursive: true });
      mkdirSync(root);
      const seen: string[] = [];
      using fresh = subscribe(root, (batch) => seen.push(...batch.events.map((event) => event.path)), opts);
      assert.ok(fresh);
      if (move) writeFileSync(path.join(moved, 'wrong'), 'old');
      const file = path.join(root, 'right');
      writeFileSync(file, 'new');
      await delay(160);
      assert.ok(seen.includes(file), JSON.stringify(seen));
      assert.ok(!seen.includes(path.join(root, 'wrong')));
    }
  });
}

await test('unresolvable links do not prevent watching siblings at startup or after a move', async () => {
  using tree = fixture();
  const { events } = tree;
  using incoming = fixture();
  for (const root of [tree.root, incoming.root]) {
    writeFileSync(path.join(root, 'file'), 'x');
    symlinkSync('ignored', path.join(root, 'ignored'));
    symlinkSync('loop', path.join(root, 'loop'));
    symlinkSync('file/child', path.join(root, 'invalid'));
    mkdirSync(path.join(root, 'sibling'));
  }
  tree.start();
  const moved = path.join(tree.root, 'moved');
  renameSync(incoming.root, moved);
  await tree.waitFor(() => events.some((event) => event.path === moved));
  for (const root of [tree.root, moved]) {
    const file = path.join(root, 'sibling', 'after');
    writeFileSync(file, 'x');
    await tree.waitFor(() => events.some((event) => event.path === file));
  }
});

await test('recreated folders still register before debounce', async () => {
  using tree = fixture(400);
  const { events } = tree;
  const dir = path.join(tree.root, 'build');
  mkdirSync(dir);
  tree.start();
  rmSync(dir, { recursive: true });
  await tree.waitFor(() => events.some((event) => event.path === dir && event.type === 'delete'));
  mkdirSync(dir);
  await delay(100);
  const file = path.join(dir, 'brief');
  writeFileSync(file, 'x');
  unlinkSync(file);
  await delay(750);
  assert.ok(
    events.some((event) => event.path === file),
    JSON.stringify(events),
  );
});

await test('moves before the initial debounce do not leave stale registrations', async () => {
  using tree = fixture(200);
  const { root, events, start, waitFor } = tree;
  start();
  const replaced = path.join(root, 'replaced');
  const moved = path.join(root, 'moved');
  const temporary = path.join(root, 'temporary');
  mkdirSync(replaced);
  mkdirSync(moved);
  await delay(80);
  mkdirSync(temporary);
  renameSync(temporary, replaced);
  renameSync(moved, temporary);
  renameSync(temporary, moved);
  await delay(500);
  const files = [replaced, moved].map((dir) => path.join(dir, 'live'));
  for (const file of files) writeFileSync(file, 'x');
  await waitFor(() => files.every((file) => events.some((event) => event.path === file)));
});

for (const operation of ['swap', 'rotation', 'exchange']) {
  await test(`filtered watches survive a directory ${operation}`, async (context) => {
    using tree = fixture(80);
    const { root, events, start, waitFor } = tree;
    const dirs = [path.join(root, 'a'), path.join(root, 'b'), path.join(root, 'c')] as const;
    for (const dir of dirs) mkdirSync(path.join(dir, 'child'), { recursive: true });
    start();
    if (operation === 'exchange') {
      const result = spawnSync('mv', ['--exchange', '-T', dirs[0], dirs[2]], { encoding: 'utf8' });
      if (result.status !== 0) {
        context.skip(result.stderr || 'mv --exchange unavailable');
        return;
      }
    } else {
      const temporary = path.join(root, 'temporary');
      renameSync(dirs[0], temporary);
      renameSync(dirs[1], dirs[0]);
      if (operation === 'rotation') renameSync(dirs[2], dirs[1]);
      renameSync(temporary, operation === 'rotation' ? dirs[2] : dirs[1]);
    }
    await delay(350);
    const probes = dirs.flatMap((dir) => [path.join(dir, 'probe'), path.join(dir, 'child', 'probe')]);
    for (const file of probes) writeFileSync(file, 'after');
    await waitFor(() => probes.every((file) => events.some((event) => event.path === file)));
  });
}

await test('moving a large filtered subtree keeps the deepest directories responsive', { skip: process.platform !== 'linux' }, async () => {
  using tree = fixture(50);
  const { root, events, start, waitFor } = tree;
  const before = path.join(root, 'before');
  const after = path.join(root, 'after');
  for (let i = 0; i < 5000; i++) mkdirSync(path.join(before, String(i)), { recursive: true });
  start();
  renameSync(before, after);
  await waitFor(() => events.some((event) => event.path === after && event.type === 'create'));
  const file = path.join(after, '4999', 'probe');
  writeFileSync(file, 'after');
  await waitFor(() => events.some((event) => event.path === file));
});

for (const ignore of [[], ['ignored']]) {
  const mode = ignore.length > 0 ? 'filtered' : 'unfiltered';
  await test(`a new ${mode} subscriber sees edits and renames coalesced by an older subscriber`, async () => {
    using tree = fixture();
    const { root, waitFor } = tree;
    const opts = { ignore, debounceMs: 200 };
    const f = path.join(root, 'f');
    const g = path.join(root, 'g');
    const h = path.join(root, 'h');
    const original: WatchEvent[] = [];
    const edits: WatchEvent[] = [];
    const moves: WatchEvent[] = [];
    using first = subscribe(root, (batch) => original.push(...batch.events), opts);
    writeFileSync(f, 'before');
    await delay(50);
    using second = subscribe(root, (batch) => edits.push(...batch.events), opts);
    writeFileSync(f, 'after');
    await waitFor(() => edits.some((event) => event.path === f && event.type === 'update'));
    assert.ok(!edits.some((event) => event.type === 'create'));
    renameSync(f, g);
    await delay(50);
    using third = subscribe(root, (batch) => moves.push(...batch.events), opts);
    renameSync(g, h);
    await waitFor(() => moves.some((event) => event.path === h && event.type === 'create'));
    assert.ok(moves.some((event) => event.path === g && event.type === 'delete'));
    assert.ok(!moves.some((event) => event.path === f));
    assert.ok(first && second && third);
  });

  await test(
    `an unreadable child reports an error without disabling ${mode} siblings`,
    {
      skip: process.platform !== 'linux' || process.getuid?.() === 0,
    },
    async () => {
      using tree = fixture();
      const { root } = tree;
      const child = path.join(root, 'locked');
      const file = path.join(root, 'visible', 'probe');
      mkdirSync(child, { mode: 0 });
      mkdirSync(path.dirname(file));
      try {
        const errors: Error[] = [];
        const seen: WatchEvent[] = [];
        using listener = subscribe(
          root,
          (batch) => {
            if (batch.error) errors.push(batch.error);
            seen.push(...batch.events);
          },
          { ignore, debounceMs: 20 },
        );
        assert.ok(listener);
        writeFileSync(file, 'ok');
        await delay(300);
        assert.ok(errors.length > 0);
        assert.ok(seen.some((event) => event.path === file));

        // A later subscriber should retry the child once access is restored.
        chmodSync(child, 0o700);
        const recovered: WatchEvent[] = [];
        using fresh = subscribe(root, (batch) => recovered.push(...batch.events), { ignore, debounceMs: 20 });
        assert.ok(fresh);
        const probe = path.join(child, 'after');
        writeFileSync(probe, 'ok');
        await delay(250);
        assert.ok(recovered.some((event) => event.path === probe));
      } finally {
        chmodSync(child, 0o700);
      }
    },
  );
}

await test('a filtered subscription throws when the kernel runs out of watches', { skip: process.platform !== 'linux' }, (context) => {
  using tree = fixture();
  const { root } = tree;
  for (const dir of ['one', 'two', 'three']) mkdirSync(path.join(root, dir));

  // Inject faults only in the child process. Do not exhaust the host's watch quota.
  const library = path.join(root, 'limit.so');
  const build = spawnSync('cc', ['-shared', '-fPIC', '-x', 'c', '-', '-o', library, '-ldl'], {
    encoding: 'utf8',
    input: `
      #define _GNU_SOURCE
      #include <dlfcn.h>
      #include <errno.h>
      #include <sys/inotify.h>
      int inotify_add_watch(int fd, const char *path, uint32_t mask) {
        static int count;
        if (++count == 1) {
          int (*add)(int, const char *, uint32_t) = dlsym(RTLD_NEXT, "inotify_add_watch");
          return add(fd, path, mask);
        }
        errno = count == 2 ? EACCES : ENOSPC;
        return -1;
      }
    `,
  });
  if (build.error && 'code' in build.error && build.error.code === 'ENOENT') {
    context.skip('cc unavailable');
    return;
  }
  assert.equal(build.status, 0, build.stderr);
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import { subscribe } from './index.js';
    assert.throws(() => subscribe(process.argv[1], () => {}, { ignore: ['ignored'] }), /watch limit reached/);
  `,
      root,
    ],
    { encoding: 'utf8', env: { ...process.env, LD_PRELOAD: library }, timeout: 5000 },
  );
  assert.equal(result.status, 0, result.stderr);
});

await test('subscriptions share again after a write is coalesced into a create', { skip: process.platform !== 'linux' }, async () => {
  using tree = fixture(100);
  const { root, events, start, waitFor } = tree;
  start();
  const file = path.join(root, 'created');
  writeFileSync(file, 'a');
  await delay(40);
  appendFileSync(file, 'b');
  await waitFor(() => events.some((event) => event.path === file));
  await delay(300);
  const before = watches();
  const seen: WatchEvent[] = [];
  using second = subscribe(root, (batch) => seen.push(...batch.events), { debounceMs: 100, ignore: ['ignored'] });
  assert.ok(second);
  assert.equal(watches(), before);
  appendFileSync(file, 'c');
  await waitFor(() => seen.some((event) => event.path === file && event.type === 'update'));
});

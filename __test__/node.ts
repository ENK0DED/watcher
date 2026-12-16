import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { __napiBindingTarget, subscribe, type WatchEvent } from '../index.js';
import { watches } from './inotify.ts';

await test('native binding reports a rename and filters ignored files', { timeout: 5000 }, async (context) => {
  assert.equal(__napiBindingTarget, 'native');
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'watcher-node-'));
  const source = path.join(directory, 'before.txt');
  const destination = path.join(directory, 'after.txt');
  const ignored = path.join(directory, 'ignored.log');
  const received: WatchEvent[] = [];
  const renamed = Promise.withResolvers<WatchEvent[]>();

  context.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(source, 'content');
  const subscription = subscribe(
    directory,
    ({ error, events }) => {
      if (error) {
        renamed.reject(error);
        return;
      }
      received.push(...events);
      if (
        received.some((event) => event.path === source && event.type === 'delete') &&
        received.some((event) => event.path === destination && event.type === 'create')
      ) {
        renamed.resolve(received);
      }
    },
    { ignore: ['*.log'] },
  );

  context.after(() => {
    subscription.unsubscribe();
  });
  await writeFile(ignored, 'ignored');
  await rename(source, destination);
  const events = await renamed.promise;
  assert.ok(!events.some((event) => event.path === ignored));
});

await test('atomic replacement is reported and later edits remain visible', { timeout: 5000 }, async (context) => {
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'watcher-save-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'file');
  const temporary = path.join(directory, 'file.tmp');
  await writeFile(file, 'original');
  const received: WatchEvent[] = [];
  let change = Promise.withResolvers<string>();
  const subscription = subscribe(
    pathToFileURL(directory),
    ({ error, events }) => {
      if (error) change.reject(error);
      received.push(...events);
      const saved = events.find((event) => event.path === file && event.type !== 'delete');
      if (saved) change.resolve(saved.type);
    },
    { ignore: ['*.tmp'], debounceMs: 20 },
  );
  context.after(() => {
    subscription.unsubscribe();
  });
  await writeFile(temporary, 'replacement');
  await rename(temporary, file);
  await change.promise;
  change = Promise.withResolvers<string>();
  await writeFile(file, 'next');
  assert.equal(await change.promise, 'update');
  assert.ok(!received.some((event) => event.path === temporary));
});

await test('a stalled consumer gets one overflow notification and recovers', { timeout: 5000 }, async (context) => {
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'watcher-queue-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const overflow = Promise.withResolvers<Error>();
  const recovered = Promise.withResolvers<string>();
  let errors = 0;
  let batches = 0;
  const last = path.join(directory, 'last');
  const subscription = subscribe(
    Buffer.from(directory),
    ({ error, events }) => {
      if (error) {
        errors++;
        overflow.resolve(error);
      } else {
        batches++;
        if (events.some((event) => event.path === last)) recovered.resolve(last);
      }
    },
    { debounceMs: 2 },
  );
  context.after(() => {
    subscription.unsubscribe();
  });
  const blocker = new Int32Array(new SharedArrayBuffer(4));
  for (let index = 0; index < 36; index++) {
    writeFileSync(path.join(directory, String(index)), 'x');
    Atomics.wait(blocker, 0, 0, 15);
  }
  const failure = await overflow.promise;
  assert.match(failure.message, /overflow.*Rescan/);
  assert.ok(batches <= 16);
  await writeFile(last, 'x');
  await recovered.promise;
  assert.equal(errors, 1);
});

await test('terminating an active worker releases only its own watches', { timeout: 5000 }, async (context) => {
  const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'watcher-worker-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const change = Promise.withResolvers<string>();
  const subscription = subscribe(directory, ({ events }) => {
    if (events[0]) change.resolve(events[0].path);
  });
  context.after(() => {
    subscription.unsubscribe();
  });
  const baseline = process.platform === 'linux' ? watches() : undefined;
  const worker = new Worker(new URL('worker.ts', import.meta.url), { workerData: directory });
  context.after(async () => {
    await worker.terminate();
  });
  await once(worker, 'message');
  if (baseline !== undefined) assert.equal(watches(), baseline + 1);
  await worker.terminate();
  const file = path.join(directory, 'after');
  await writeFile(file, 'ok');
  assert.equal(await change.promise, file);
  if (baseline !== undefined) assert.equal(watches(), baseline);
});

await test('unref allows exit and ref restores event loop liveness', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'watcher-ref-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const setup = `import { subscribe } from './index.js';
    const subscription = subscribe(process.argv[1], () => {}).unref();`;
  for (const referenced of [false, true]) {
    const script =
      setup +
      (referenced
        ? `
      subscription.ref();
      setTimeout(() => { console.log('alive'); subscription.unsubscribe() }, 100).unref();
    `
        : '');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, directory], { encoding: 'utf8', timeout: 3000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), referenced ? 'alive' : '');
  }
});

await test('a handled exception in one callback does not discard the rest of the queue', async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), 'watcher-throw-'));
  context.after(() => rm(root, { force: true, recursive: true }));
  const script = `
    import { subscribe } from './index.js';
    import { writeFileSync } from 'node:fs';
    import path from 'node:path';
    const root = process.argv[1];
    let errors = 0;
    process.on('uncaughtException', (e) => {
      if(e.message !== 'expected') throw e;
      errors++;
    });
    const files = [];
    const sub = subscribe(root, ({ events }) => {
      for (const event of events) files.push(path.basename(event.path));
      if(files.length === 1) throw new Error('expected');
    }, {debounceMs: 10});
    for (const name of ['a','b','c']) {
      writeFileSync(path.join(root,name), 'x');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,80);
    }
    setTimeout(() => { sub.unsubscribe(); console.log(JSON.stringify({errors,files})) }, 200);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, root], { encoding: 'utf8', timeout: 4000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { errors: 1, files: ['a', 'b', 'c'] });
});

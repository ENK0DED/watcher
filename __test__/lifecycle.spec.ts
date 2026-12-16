import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { subscribe } from '../index.js';

import { watches } from './inotify.ts';

test('unsubscribe cancels already queued callbacks', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'watch-'));
  let calls = 0;
  const subscription = subscribe(root, () => {
    calls++;
  });
  try {
    writeFileSync(path.join(root, 'file'), 'x');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    subscription.unsubscribe();
    await delay(150);
    expect(calls).toBe(0);
  } finally {
    subscription.unsubscribe();
    rmSync(root, { recursive: true, force: true });
  }
});

test.if(process.platform === 'linux')('shares watches and prunes ignored subtrees', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'watch-'));
  const options = { ignore: ['node_modules', 'build/**'] };
  mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
  mkdirSync(path.join(root, 'build', 'assets'), { recursive: true });
  const before = watches();
  const first = subscribe(
    root,
    () => {
      /* no events expected */
    },
    options,
  );
  const second = subscribe(
    root,
    () => {
      /* no events expected */
    },
    options,
  );
  try {
    expect(watches() - before).toBe(1);
    first.unsubscribe();
    expect(watches() - before).toBe(1);
    second.unsubscribe();
    await delay(100);
    expect(watches()).toBe(before);
  } finally {
    first.unsubscribe();
    second.unsubscribe();
    rmSync(root, { recursive: true, force: true });
  }
});

test('disposal, abort and shallow mode are independent', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'watch-'));
  const child = path.join(root, 'nested');
  mkdirSync(child);
  const controller = new AbortController();
  const deep: string[] = [];
  const shallow: string[] = [];
  const cancelled: string[] = [];
  const disposed: string[] = [];
  try {
    using full = subscribe(Buffer.from(root), ({ events }) => deep.push(...events.map((event) => event.path)), { debounceMs: 20 });
    using top = subscribe(pathToFileURL(root), ({ events }) => shallow.push(...events.map((event) => event.path)), { recursive: false });
    using abortable = subscribe(root, ({ events }) => cancelled.push(...events.map((event) => event.path)), { signal: controller.signal, debounceMs: 20 });
    expect(full.unref().ref()).toBe(full);
    expect(top).toBeDefined();
    expect(abortable).toBeDefined();
    {
      using short = subscribe(root, ({ events }) => disposed.push(...events.map((event) => event.path)), { debounceMs: 20 });
      expect(short).toBeDefined();
    }
    writeFileSync(path.join(child, 'nested.txt'), 'a');
    writeFileSync(path.join(root, 'top.txt'), 'b');
    controller.abort();
    await delay(350);
    expect(deep.some((file) => file.endsWith('nested.txt'))).toBe(true);
    expect(shallow.some((file) => file.endsWith('top.txt'))).toBe(true);
    expect(shallow.some((file) => file.endsWith('nested.txt'))).toBe(false);
    expect(cancelled).toEqual([]);
    expect(disposed).toEqual([]);
    expect(() => subscribe(root, console.log, { signal: controller.signal })).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects invalid watch options', () => {
  for (const debounceMs of [0, -1, 0.1, Number.NaN, Infinity, 2 ** 32]) {
    expect(() => subscribe('.', console.log, { debounceMs })).toThrow(RangeError);
  }
  expect(() => subscribe('.', console.log, { recursive: 1 as unknown as boolean })).toThrow(TypeError);
  expect(() => subscribe('.', console.log, { signal: {} as AbortSignal })).toThrow(TypeError);
  expect(() => subscribe(new URL('https://example.com/'), console.log)).toThrow(TypeError);
});

test('filtered trees follow new and moved directories, including moves across an ignore boundary', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'watch-'));
  const events: string[] = [];
  const errors: Error[] = [];
  const options = { ignore: ['ignored'], debounceMs: 20 };
  const subscription = subscribe(
    root,
    (batch) => {
      if (batch.error) errors.push(batch.error);
      events.push(...batch.events.map((event) => event.path));
    },
    options,
  );
  try {
    const initial = path.join(root, 'initial');
    const ignored = path.join(root, 'ignored');
    const visible = path.join(root, 'visible');
    mkdirSync(path.join(initial, 'child'), { recursive: true });
    await delay(200);
    writeFileSync(path.join(initial, 'child', 'first.txt'), 'a');
    await delay(200);
    renameSync(initial, ignored);
    await delay(200);
    writeFileSync(path.join(ignored, 'child', 'hidden.txt'), 'b');
    await delay(200);
    expect(events.some((file) => file.endsWith('hidden.txt'))).toBe(false);
    renameSync(ignored, visible);
    await delay(200);
    writeFileSync(path.join(visible, 'child', 'last.txt'), 'c');
    await delay(200);
    expect(errors).toEqual([]);
    expect(events.some((file) => file.endsWith('first.txt'))).toBe(true);
    expect(events.some((file) => file.endsWith(path.join('visible', 'child', 'last.txt')))).toBe(true);
  } finally {
    subscription.unsubscribe();
    rmSync(root, { recursive: true, force: true });
  }
});

test('closing in a callback discards the rest of the queue without affecting another subscriber', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'watch-'));
  const delivered: string[] = [];
  let calls = 0;
  const options = { debounceMs: 10 };
  const once = subscribe(
    root,
    () => {
      calls++;
      once.unsubscribe();
    },
    options,
  );
  const continuing = subscribe(
    root,
    ({ events }) => {
      delivered.push(...events.map((event) => event.path));
    },
    options,
  );
  try {
    const blocker = new Int32Array(new SharedArrayBuffer(4));
    for (const name of ['a', 'b', 'c']) {
      writeFileSync(path.join(root, name), 'x');
      Atomics.wait(blocker, 0, 0, 60);
    }
    await delay(250);
    expect(calls).toBe(1);
    const names = new Set(delivered.map((file) => path.basename(file)));
    for (const name of ['a', 'b', 'c']) expect(names.has(name)).toBe(true);
  } finally {
    once.unsubscribe();
    continuing.unsubscribe();
    rmSync(root, { force: true, recursive: true });
  }
});

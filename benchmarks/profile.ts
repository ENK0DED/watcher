import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { watches } from '../__test__/inotify.ts';
import { subscribe, type Subscription } from '../index.js';

const count = Number(process.argv[2] ?? 2500);
const rounds = Number(process.argv[3] ?? 3);
if (![count, rounds].every((value) => Number.isSafeInteger(value) && value > 0)) throw new RangeError('Expected positive subscription and round counts');
const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'watch-profile-'));
const linux = process.platform === 'linux';
const rows: Record<string, string | number>[] = [];
const directories = 64;
let cpu = process.cpuUsage();
let start = performance.now();

function measure(phase: string, registrations: number) {
  const { rss, heapUsed } = process.memoryUsage();
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  rows.push({
    phase,
    wallMs: elapsed.toFixed(2),
    cpuMs: ((user + system) / 1000).toFixed(2),
    rssMiB: (rss / 1_048_576).toFixed(2),
    heapMiB: (heapUsed / 1_048_576).toFixed(2),
    watches: linux ? registrations : 'n/a',
  });
  cpu = process.cpuUsage();
  start = performance.now();
}

async function cycle(round: number) {
  const before = linux ? watches() : 0;
  const delivered = new Set<number>();
  const subscriptions: Subscription[] = [];
  const file = path.join(root, '0', String(round));
  const pending = Promise.withResolvers<number>();
  const timer = setTimeout(() => {
    pending.reject(new Error('Timed out waiting for all subscribers'));
  }, 10_000);
  try {
    for (let i = 0; i < count; i++) {
      subscriptions.push(
        subscribe(
          root,
          ({ error, events }) => {
            if (error) pending.reject(error);
            if (events.some((event) => event.path === file)) delivered.add(i);
            if (delivered.size === count) pending.resolve(delivered.size);
          },
          { ignore: ['ignored'], debounceMs: 20 },
        ),
      );
    }
    const installed = linux ? watches() - before : 0;
    measure('subscribed', installed);
    if (linux) assert.equal(installed, directories + 1);
    writeFileSync(file, 'change');
    await pending.promise;
    measure('delivered', installed);
  } finally {
    clearTimeout(timer);
    for (const subscription of subscriptions) subscription.unsubscribe();
  }
  subscriptions.length = 0;
  delivered.clear();
  await delay(150);
  globalThis.gc?.();
  const remaining = linux ? watches() - before : 0;
  measure('closed', remaining);
  assert.equal(remaining, 0);
}

try {
  for (let i = 0; i < directories; i++) {
    mkdirSync(path.join(root, String(i)));
    mkdirSync(path.join(root, 'ignored', String(i)), { recursive: true });
  }
  globalThis.gc?.();
  measure('baseline', 0);
  for (let round = 0; round < rounds; round++) await cycle(round);
  console.log(process.version, process.platform, process.arch, count, 'subscriptions per round');
  console.table(rows);
} finally {
  rmSync(root, { recursive: true, force: true });
}

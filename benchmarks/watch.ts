import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import parcel from '@parcel/watcher';
import { watch as watchWithChokidar } from 'chokidar';

import { subscribe } from '../index.js';

type Stop = () => Promise<void> | void;
type Adapter = (root: string, record: (file: string) => void, fail: (error: unknown) => void, ignored?: string) => Promise<Stop> | Stop;

const adapters: Record<string, Adapter> = {
  watcher(root, record, fail, ignored) {
    const subscription = subscribe(
      root,
      ({ error, events }) => {
        if (error) fail(error);
        for (const event of events) record(event.path);
      },
      ignored ? { ignore: [ignored] } : {},
    );
    return () => {
      subscription.unsubscribe();
    };
  },
  async '@parcel/watcher'(root, record, fail, ignored) {
    const subscription = await parcel.subscribe(
      root,
      (error, events) => {
        if (error) {
          fail(error);
          return;
        }
        for (const event of events) record(event.path);
      },
      ignored ? { ignore: [ignored] } : {},
    );
    return async () => {
      await subscription.unsubscribe();
    };
  },
  async chokidar(root, record, fail, ignored) {
    const watcher = watchWithChokidar(root, { ignoreInitial: true, ignored });
    watcher.on('add', record).on('error', fail);
    await once(watcher, 'ready');
    return async () => {
      await watcher.close();
    };
  },
  'node:fs.watch'(root, record, fail, ignored) {
    const watcher = watch(root, { recursive: true }, (_, filename) => {
      if (!filename) return;
      const file = path.resolve(root, filename);
      // fs.watch has no exclusion option. Filter its notifications in JS.
      if (!ignored || !file.startsWith(ignored + path.sep)) record(file);
    });
    watcher.on('error', fail);
    return () => {
      watcher.close();
    };
  },
};

const files = Number(process.argv[2] ?? 500);
const rounds = Number(process.argv[3] ?? 3);
if (![files, rounds].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error('Expected positive integers for files and rounds');

const workloads = ['burst', 'large', 'ignored', 'sustained'];
const selected = process.argv[4] ?? 'burst';
if (selected !== 'all' && !workloads.includes(selected)) throw new Error('Expected burst, large, ignored, sustained or all');

async function run(adapter: Adapter, workload: string) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'watch-bench-'));
  let stop: Stop | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const ignored = workload === 'ignored' ? path.join(root, 'ignored') : undefined;
    const directories = Array.from({ length: workload === 'large' ? 512 : 32 }, (_, index) => path.join(root, String(index)));
    for (const directory of directories) mkdirSync(directory);
    if (ignored) mkdirSync(ignored);
    if (ignored || workload === 'large') {
      for (let i = 0; i < 512; i++) {
        const dir = path.join(ignored ?? root, String(i));
        if (ignored) mkdirSync(dir);
        for (let j = 0; j < 20; j++) writeFileSync(path.join(dir, 'seed-' + String(j)), 'seed');
      }
    }
    const paths = Array.from({ length: files }, (_, index) => path.join(root, String(index % directories.length), String(index)));
    const remaining = new Map<string, number>();
    const latencies: number[] = [];
    let leaks = 0;
    const completed = Promise.withResolvers<number>();
    const started = performance.now();
    stop = await adapter(
      root,
      (file) => {
        if (ignored && file.startsWith(ignored + path.sep)) leaks++;
        const sent = remaining.get(file);
        if (sent === undefined) return;
        remaining.delete(file);
        const now = performance.now();
        latencies.push(now - sent);
        if (latencies.length === files) completed.resolve(now);
      },
      completed.reject,
      ignored,
    );
    const ready = performance.now();
    for (const [i, file] of paths.entries()) {
      if (workload === 'sustained' && i > 0 && i % 25 === 0) await delay(10);
      if (ignored) writeFileSync(path.join(ignored, String(i % 512), String(i)), 'noise');
      remaining.set(file, performance.now());
      writeFileSync(file, 'data');
    }
    timer = setTimeout(() => {
      completed.resolve(performance.now());
    }, 5000);
    const end = await completed.promise;
    const missing = remaining.size;
    if (ignored) await delay(200);
    latencies.sort((a, b) => a - b);
    const percentile = (q: number) => latencies[Math.ceil(latencies.length * q) - 1]?.toFixed(2) ?? '-';
    const duration = end - ready;
    return {
      setupMs: (ready - started).toFixed(2),
      totalMs: duration.toFixed(2),
      filesPerSec: Math.round(((files - missing) * 1000) / duration),
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
      missing,
      leaks,
    };
  } finally {
    clearTimeout(timer);
    await stop?.();
    rmSync(root, { force: true, recursive: true });
  }
}

console.log('Node', process.version, process.platform, process.arch, files, 'visible writes per run,', rounds, 'rounds');
const results = [];
const entries = Object.entries(adapters);
for (const workload of selected === 'all' ? workloads : [selected]) {
  for (let round = 0; round < rounds; round++) {
    for (const [name, adapter] of entries) {
      const row = await run(adapter, workload);
      results.push({ workload, round: round + 1, name, ...row });
      if (row.missing || row.leaks) process.exitCode = 1;
    }
    const first = entries.shift();
    if (first) entries.push(first);
  }
}
console.table(results);

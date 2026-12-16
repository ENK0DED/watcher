# @enk0ded/watcher

[![CI](https://github.com/ENK0DED/watcher/actions/workflows/CI.yml/badge.svg)](https://github.com/ENK0DED/watcher/actions/workflows/CI.yml)

> A high-performance file system watcher for Node.js, written in Rust and exposed via N-API bindings.

## Features

- **High Performance**: Uses native OS APIs (inotify on Linux, FSEvents on macOS, ReadDirectoryChangesW on Windows)
- **Cross-Platform**: Works on Linux, macOS, and Windows
- **Event Debouncing**: Built-in debouncing to coalesce rapid file system changes
- **Glob Pattern Support**: Flexible ignore patterns using glob syntax
- **Recursive Watching**: Automatically watches all subdirectories
- **TypeScript First**: Full TypeScript support with comprehensive type definitions

## Installation

```bash
bun add @enk0ded/watcher
```

TypeScript consumers need Node.js type declarations (for example, `bun add -d @types/node@24`) and a library configuration that includes `ESNext.Disposable` for `Symbol.dispose`. Bun projects can use `@types/bun`, which includes the Node types.

## Usage

```typescript
import { subscribe } from '@enk0ded/watcher';

// Start watching a directory
const subscription = subscribe(
  '/path/to/watch',
  ({ error, events }) => {
    if (error) {
      console.error('Watch error:', error);
      return;
    }

    for (const event of events) {
      console.log(`${event.type}: ${event.path}`);
    }
  },
  { ignore: ['node_modules', '*.log', '.git/**'] },
);

// Later, stop watching
subscription.unsubscribe();
```

For a scoped watch, use `using` to stop delivery when the scope ends. You can also abort earlier.

```typescript
async function watchUntilCancelled(signal: AbortSignal) {
  using subscription = subscribe(new URL('./src/', import.meta.url), console.log, {
    signal,
    debounceMs: 40,
    recursive: false,
  });
  await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}
```

## API

### `subscribe(directory, callback, options?)`

Subscribes to file system changes in a directory.

#### Parameters

- `directory` accepts a string, a Node.js `Buffer` or a `file:` URL pointing to an existing directory. Event paths are always strings.
- `callback` (`({ error, events }: { error?: Error; events: WatchEvent[] }) => void`): Function called with each batch of changes, or with an `error` if watching fails
- `options` (`WatchOptions`, optional): Configuration options
  - `ignore` (`string[]`, optional): Patterns to ignore (file paths or glob patterns). Each pattern is matched against both the path relative to `directory` and the absolute path, and ignoring a directory also ignores everything inside it.
  - `recursive` defaults to `true`. Set it to `false` to watch only the directory and its immediate children.
  - `debounceMs` sets the debounce interval in milliseconds. It defaults to 100 and accepts integers from 1 to 2,147,483,647.
  - `signal` accepts an `AbortSignal`. Aborting stops delivery. If already aborted, `subscribe` throws the signal's reason.

#### Returns

A `Subscription` keeps watching even if the handle is garbage collected. Call `unsubscribe()` or `[Symbol.dispose]()` to stop, including callbacks already queued for delivery. Both operations are idempotent.

By default, each subscription keeps the event loop alive. Use `unref()` to allow the process to exit and `ref()` to restore the default. Both methods return the subscription and leave other subscriptions unchanged.

#### Errors

`subscribe` throws a `TypeError` if an argument has the wrong type, and an `Error` if a value is invalid: an empty directory path, a directory that doesn't exist, a path that isn't a directory, or an invalid glob pattern. On Linux and Android, exhausting the inotify watch limit during setup also makes `subscribe` throw, including when ignore patterns are set. Errors that happen while watching are passed to the callback as `error`.

If the operating system reports that events may have been lost, the callback receives an error asking you to rescan the watched directory, with an empty `events` array. Refresh any cached state from disk. On Linux and Android the watcher also attempts to restore recursive registrations after kernel overflow. If the watch limit prevents the old and new streams from overlapping, recovery releases the old watches and retries once. If registration still fails, unsubscribe all affected listeners to free their watches, resolve the reported error, then subscribe again and rescan. An unreadable child directory can produce a callback error while accessible siblings continue to be watched.

If JavaScript falls behind, each subscription queues up to 16 batches or 16,384 events. When either limit is exceeded, the watcher drops further batches until JavaScript drains the queue and reports one overflow error. Rescan the directory to reconcile missed changes. The limit covers pending delivery to JavaScript. The watcher does not wait for promises returned by callbacks.

### Event Types

```typescript
type WatchEvent = {
  path: string; // Absolute path to the changed file/directory
  type: 'create' | 'update' | 'delete'; // Type of change
};
```

Renames and moves are reported as a `delete` of the old path and a `create` of the new one. Paths are based on the real path of the watched directory, with symlinks resolved (on macOS, for example, `/tmp` is reported as `/private/tmp`).

On macOS, the first batch can include a `create` for a path created just before subscription. A file created and removed within the debounce window can produce a `delete` without a preceding `create`. A directory swap can end with a `delete` for a path that still exists. Check the affected paths on disk if you need their final state.

## Development

### Prerequisites

- [Bun](https://bun.sh) 1.4.5 for development and CI. The addon supports Bun >= 1.3.5.
- [Rust](https://rustup.rs) >= 1.99.0
- Node.js >= 24

### Building

The build generates the native addon, `binding.js` and `binding.d.ts` from [lib.rs](./src/lib.rs). The public API lives in `index.js` and `index.d.ts`. Use the build scripts so the generator writes to the correct files.

```bash
# Install dependencies
bun install --frozen-lockfile

# Build
bun run build

# Build in debug mode
bun run build:debug
```

### Testing

Build the native addon first, then run the [Bun test suite](https://bun.com/docs/test), the Node.js integration and stress tests and the Rust unit tests.

```bash
bun test
bun run test:node
cargo test --locked
```

### Linting and formatting

```bash
# Lint with Oxlint, fixing what can be fixed automatically
bun lint

# Format with Oxfmt and rustfmt
bun run format

# Check the library, benchmark and tests
bun run typecheck
```

`bun run typecheck` runs [`bun check`](https://bun.com/docs/runtime/check) with the root and `__test__` configurations. Both check declarations without emitting files. The native build generates `binding.d.ts`.

Bun 1.4.5 embeds TypeScript 7.0.2. The project pins TypeScript 7.1.1-rc for editors and comparison. To check both projects with the RC, run `bunx tsc -p . && bunx tsc -p __test__`.

### CI

CI builds every target in `napi.targets`. Bun tests run on Linux (glibc and musl, x64 and arm64), macOS (Intel and Apple silicon) and Windows (x64). Node.js 24 and 26 run integration and stress tests on Linux x64 glibc. After collecting the artifacts, CI packs and installs the main package and Linux x64 glibc addon offline in a temporary directory, then verifies both declaration files and a real file event.

### Release

The release action of this package releases multiple NPM packages for different platforms and adds them to `optionalDependencies` before releasing the main package.

Your package manager will choose which native package it should install automatically. The per-platform packages are generated in CI by `napi create-npm-dirs` and `napi artifacts`.

## Performance

Within a JavaScript environment, subscriptions with the same canonical directory path, filesystem identity, recursion mode, debounce interval and ignore patterns can share a native watcher. When changes are pending, a new subscription starts a separate watcher so coalescing cannot hide subsequent edits or replay earlier ones. Pattern order and duplicates do not matter. Callbacks and queues remain independent. Glob patterns are compiled once and ancestor matches are cached per batch.

On Linux and Android, filtered recursive watches skip ignored subtrees during registration. A worker starts registering new directories before the debounce timer fires. A bounded queue falls back to scanning on delivery when busy. Files already present at registration can produce create events. If these extra events would exceed the delivery limit, the watcher reports a rescan error and preserves the original directory events. With or without ignore patterns, changes inside a new directory can be missed before its watch is installed. Unfiltered watches can miss even files that remain on disk. Windows and macOS use native tree-wide notifications and filter events before delivery.

### Benchmarks

```bash
bun run build
bun run bench 500 3
bun run bench 1000 2 all
bun run profile 5000 15
```

The benchmark takes a visible file count, a round count and a workload. It rotates watcher, `@parcel/watcher`, Chokidar and `node:fs.watch` with their default batching behavior.

- `burst` (default) writes files across 32 directories.
- `large` starts with 10,240 files in 512 directories.
- `ignored` adds a 10,240-file excluded subtree and one ignored write per visible write. The Node adapter filters events in JavaScript.
- `sustained` pauses for 10 ms after every 25 writes.
- `all` runs all four workloads.

Setup time excludes fixture creation. Throughput measures visible files per second from the first burst through final delivery, including pauses. The p50, p95 and p99 latencies measure each write through its first notification, including debounce and time blocked by synchronous writes. Missing paths five seconds after writing or unexpected ignored paths cause a nonzero exit.

The profile takes a subscription count and a round count, defaulting to 2,500 and 3. It reports process CPU time, wall time, resident memory and JavaScript heap use. Each round verifies delivery to every subscriber. On Linux it also checks that the subscriptions share 65 directory registrations and that closing them releases all 65. The cleanup measurement includes a 150 ms wait and garbage collection.

## Release package

Packages are published with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers), so no npm token is needed. On npmjs.com, add a trusted publisher (GitHub Actions, repository `ENK0DED/watcher`, workflow `CI.yml`) to `@enk0ded/watcher` and to each `@enk0ded/watcher-*` platform package.

For a new version, run `npm version <version>` on a clean branch. The version script regenerates the native loader and declarations. If the branch already contains the intended version, skip the version bump and check that the generated files match a fresh build.

Push the release branch and open a pull request against `main`. After the checks pass, ensure the final commit on `main` has the exact version as its subject (for example, `0.6.0`). GitHub Actions runs the checks again and publishes through npm trusted publishing. A prerelease version uses the `next` tag.

Verify the main package and all platform packages on npm before marking the release complete.

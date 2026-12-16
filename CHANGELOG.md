# Changelog

## 0.6.0

### Public API

- `subscribe` now accepts Node.js buffers and file URLs as well as strings. Event paths remain absolute strings.
- Set `recursive: false` for direct children or use `debounceMs` to adjust the interval. The defaults remain recursive watching and 100 ms.
- Close a subscription with `unsubscribe()`, `using`, `Symbol.dispose` or an `AbortSignal`. Passing an already aborted signal throws its reason.
- Use `unref()` to allow process exit and `ref()` to keep the event loop alive again.

### Delivery and resource use

- Closing a subscription cancels pending callbacks, including the rest of a batch queue when closed from a callback.
- Equivalent subscriptions can share native watches within one JavaScript environment when there are no pending changes. Each subscriber has its own delivery queue and lifetime.
- A stalled subscriber can queue up to 16 batches or 16,384 events. Overflow and native event loss produce a callback error. Rescan the directory to reconcile changes. Linux and Android attempt to rebuild recursive watches after kernel overflow. If registration fails, unsubscribe the affected listeners, resolve the error and subscribe again before rescanning.
- Filtered recursive watches on Linux and Android skip ignored subtrees, avoid symlink loops and begin registering new folders before debounce completes. A file that disappears before registration can still be missed.
- Renames continue to use delete and create events. The watcher now handles undirected rename notifications and coalesces duplicate deletes in a batch. Filtered directory swaps and rotations retain their descendant watches.
- On macOS, rename notifications take precedence over creation flags for the same path in a batch. When a regular file predates the watch and was written after it started, the watcher uses its timestamps to distinguish an update from a create.

### Compatibility

- Node.js 24+, Bun 1.3.5+ and Node-API 10 remain supported. Existing string paths and callbacks require no changes.
- Native builds use Notify 9, notify-debouncer-full 0.8 and napi-rs 3.17. The minimum Rust version remains 1.99.
- Native builds temporarily pin Notify and its event types to [the upstream macOS startup fix](https://github.com/notify-rs/notify/commit/ba202f05606204d6264f1dd809f831f67b5e379f) until it ships on crates.io.

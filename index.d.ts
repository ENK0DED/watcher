import type { PathLike } from 'node:fs';
import type { WatchCallbackResult } from './binding.js';

export { __napiBindingTarget, type WatchCallbackResult, type WatchEvent } from './binding.js';

// oxlint-disable-next-line typescript/consistent-type-definitions -- Preserve declaration merging for existing consumers.
export interface WatchOptions {
  /** Ignore matching relative or absolute paths and their descendants. */
  ignore?: string[];
  /** Watch nested directories. Defaults to true. */
  recursive?: boolean;
  /** Positive integer debounce interval in milliseconds. Defaults to 100. */
  debounceMs?: number;
  /** Abort to unsubscribe. An already aborted signal throws its reason. */
  signal?: AbortSignal;
}

export declare class Subscription {
  private constructor();
  /** Stop delivery, including callbacks already queued on the JS thread. */
  unsubscribe(): void;
  [Symbol.dispose](): void;
  /** Keep the event loop alive (the default). */
  ref(): this;
  /** Allow the process to exit while watching. */
  unref(): this;
}

/** Watch until unsubscribed, disposed or aborted, even if the handle is garbage collected. */
export declare function subscribe(directory: PathLike, callback: (result: WatchCallbackResult) => void, options?: WatchOptions): Subscription;

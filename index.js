// @ts-check
import { addAbortListener } from 'node:events';
import { fileURLToPath } from 'node:url';

import { watch } from './binding.js';

export { __napiBindingTarget } from './binding.js';

export class Subscription {
  #close;
  #setReferenced;

  /**
   * @param {() => void} close
   * @param {(referenced: boolean) => void} setReferenced
   */
  constructor(close, setReferenced) {
    this.#close = close;
    this.#setReferenced = setReferenced;
  }

  unsubscribe() {
    this.#close();
  }

  [Symbol.dispose]() {
    this.unsubscribe();
  }

  ref() {
    this.#setReferenced(true);
    return this;
  }

  unref() {
    this.#setReferenced(false);
    return this;
  }
}

/**
 * @param {import('node:fs').PathLike} directory
 * @param {(result: import('./binding.js').WatchCallbackResult) => void} callback
 * @param {import('./index.js').WatchOptions} [options]
 */
export function subscribe(directory, callback, options) {
  if (directory instanceof URL) directory = fileURLToPath(directory);
  if (typeof directory !== 'string' && !Buffer.isBuffer(directory)) throw new TypeError('Directory must be a string, Buffer or file URL');
  if (typeof callback !== 'function') throw new TypeError('Callback must be a function');
  if (typeof options !== 'object' && options !== undefined) throw new TypeError('Options must be an object');

  const { ignore = [], recursive = true, debounceMs = 100, signal } = options ?? {};
  if (!Array.isArray(ignore) || ignore.some((pattern) => typeof pattern !== 'string')) throw new TypeError('ignore must be an array of strings');
  if (typeof recursive !== 'boolean') throw new TypeError('recursive must be a boolean');
  if (typeof debounceMs !== 'number') throw new TypeError('debounceMs must be a number');
  if (!Number.isInteger(debounceMs) || debounceMs < 1 || debounceMs > 2_147_483_647) throw new RangeError('debounceMs must be an integer from 1 to 2147483647');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  signal?.throwIfAborted();

  // The native callback must outlive a garbage-collected Subscription without
  // retaining the public object. Check again between batches for reentrant close.
  let active = true;
  const handle = watch(
    directory,
    (batches) => {
      for (const batch of batches) {
        if (!active) break;
        try {
          callback(batch);
        } catch (error) {
          // Surface the exception without losing other batches in this wakeup.
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    },
    ignore,
    recursive,
    debounceMs,
  );
  /** @type {Disposable | undefined} */
  let listener;
  const close = () => {
    if (!active) return;
    active = false;
    listener?.[Symbol.dispose]();
    handle.unsubscribe();
  };
  if (signal) {
    try {
      listener = addAbortListener(signal, close);
    } catch (error) {
      close();
      throw error;
    }
  }
  return new Subscription(close, (referenced) => {
    if (active) handle.setReferenced(referenced);
  });
}

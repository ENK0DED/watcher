import { parentPort, workerData } from 'node:worker_threads';
import { subscribe } from '../index.js';

subscribe(String(workerData), () => {
  // Leave the subscription active for the environment cleanup test.
});
parentPort?.postMessage('ready', []);

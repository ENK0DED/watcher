import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

export function watches() {
  let total = 0;
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      if (readlinkSync('/proc/self/fd/' + fd).includes('inotify')) {
        total += readFileSync('/proc/self/fdinfo/' + fd, 'utf8').match(/^inotify wd:/gm)?.length ?? 0;
      }
    } catch {
      // The directory descriptor used by readdirSync has already closed.
    }
  }
  return total;
}

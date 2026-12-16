#!/usr/bin/env bash
# Run after napi artifacts on the Linux x64 glibc runner.
set -euo pipefail
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
npm pack --silent --ignore-scripts --pack-destination "$scratch" . ./npm/linux-x64-gnu
(
  cd "$scratch"
  echo '{"private":true,"type":"module"}' > package.json
  npm install --offline --no-audit --no-fund --ignore-scripts ./*.tgz
  for declaration in index.d.ts binding.d.ts; do
    cmp "$OLDPWD/$declaration" "node_modules/@enk0ded/watcher/$declaration"
  done
  NAPI_RS_ENFORCE_VERSION_CHECK=1 node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { __napiBindingTarget, subscribe } from '@enk0ded/watcher';

assert.equal(__napiBindingTarget, 'native');
const created = Promise.withResolvers();
const file = resolve('installed.txt');
const subscription = subscribe('.', ({ error, events }) => {
  if (error) created.reject(error);
  if (events.some(event => event.path === file && event.type === 'create')) created.resolve();
}, { recursive: false });
const timer = setTimeout(() => created.reject(new Error('No create event from packed addon')), 5000);
try {
  await writeFile(file, 'packed');
  await created.promise;
} finally {
  clearTimeout(timer);
  subscription.unsubscribe();
}
JS
)

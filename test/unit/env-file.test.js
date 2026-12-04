import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONFIG_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/config.js'),
).href;

test('loads .env from the working directory before the CLI reads config', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.env'), 'MTF_ENV_FILE_TEST=loaded\n');

  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import ${JSON.stringify(CONFIG_URL)}; console.log(process.env.MTF_ENV_FILE_TEST ?? 'missing');`,
    ],
    { cwd: dir, encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /loaded/);
});

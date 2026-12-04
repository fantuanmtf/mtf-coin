import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  STATE_SCHEMA_VERSION,
  createDeploymentId,
  createStateStore,
  redactRpcUrl,
} from '../../src/state.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('createDeploymentId is timestamped and filesystem-safe', () => {
  const id = createDeploymentId({
    cluster: 'devnet',
    now: new Date('2026-12-04T12:34:56Z'),
    randomHex: 'abc123',
  });

  assert.equal(id, 'devnet-20261204-123456-abc123');
  assert.match(id, /^[a-z0-9-]+$/);
});

test('redactRpcUrl keeps public cluster URLs', () => {
  assert.deepEqual(redactRpcUrl('https://api.devnet.solana.com'), {
    url: 'https://api.devnet.solana.com',
    host: 'api.devnet.solana.com',
    custom: false,
    local: false,
  });
});

test('redactRpcUrl never records a custom RPC URL or its secret path', () => {
  const redacted = redactRpcUrl(
    'https://mainnet.helius-rpc.com/?api-key=SUPER_SECRET_VALUE',
  );

  assert.equal(redacted.url, null);
  assert.equal(redacted.host, null);
  assert.equal(redacted.custom, true);
  assert.equal(redacted.local, false);
  assert.doesNotMatch(JSON.stringify(redacted), /SUPER_SECRET_VALUE|helius/i);
});

test('redactRpcUrl never records a custom RPC subdomain token', () => {
  const redacted = redactRpcUrl('https://secret-subdomain.quiknode.pro/abc123');
  assert.equal(redacted.url, null);
  assert.equal(redacted.host, null);
  assert.doesNotMatch(JSON.stringify(redacted), /secret-subdomain|abc123/i);
});

test('redactRpcUrl keeps loopback URLs for local verification', () => {
  assert.deepEqual(redactRpcUrl('http://127.0.0.1:8899'), {
    url: 'http://127.0.0.1:8899',
    host: '127.0.0.1:8899',
    custom: false,
    local: true,
  });
});

test('redactRpcUrl rejects an invalid URL', () => {
  assert.throws(() => redactRpcUrl('not a url'), /invalid RPC URL/i);
});

test('state store creates a unique 0600 file and 0700 directory', (t) => {
  const dir = tempDir(t);
  const store = createStateStore({ stateDir: dir });
  const created = store.create(
    { schemaVersion: STATE_SCHEMA_VERSION, status: 'in_progress', cluster: 'devnet' },
    { id: 'devnet-test-1', now: new Date('2026-12-04T12:00:00Z') },
  );

  assert.equal(created.path, path.join(dir, 'devnet-test-1.json'));
  assert.equal(fs.statSync(created.path).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const loaded = JSON.parse(fs.readFileSync(created.path, 'utf8'));
  assert.equal(loaded.schemaVersion, STATE_SCHEMA_VERSION);
  assert.equal(loaded.createdAt, '2026-12-04T12:00:00.000Z');
  assert.equal(loaded.updatedAt, '2026-12-04T12:00:00.000Z');
});

test('state store refuses to overwrite an existing deployment record', (t) => {
  const dir = tempDir(t);
  const store = createStateStore({ stateDir: dir });
  store.create({ schemaVersion: STATE_SCHEMA_VERSION }, { id: 'same-id' });

  assert.throws(
    () => store.create({ schemaVersion: STATE_SCHEMA_VERSION }, { id: 'same-id' }),
    /EEXIST|already exists/i,
  );
});

test('state store saves atomically and updates updatedAt', (t) => {
  const dir = tempDir(t);
  const store = createStateStore({ stateDir: dir });
  const created = store.create(
    { schemaVersion: STATE_SCHEMA_VERSION, status: 'in_progress' },
    { id: 'atomic-id', now: new Date('2026-12-04T12:00:00Z') },
  );

  created.state.status = 'complete';
  store.save(created.state, created.path, {
    now: new Date('2026-12-04T12:01:00Z'),
  });

  const loaded = store.load(created.path);
  assert.equal(loaded.status, 'complete');
  assert.equal(loaded.updatedAt, '2026-12-04T12:01:00.000Z');
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes('.tmp-')),
    [],
  );
});

test('state store load rejects malformed JSON and unknown schemas', (t) => {
  const dir = tempDir(t);
  const store = createStateStore({ stateDir: dir });
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, '{not json', { mode: 0o600 });

  assert.throws(() => store.load(file), /invalid state JSON/i);

  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 999 }), { mode: 0o600 });
  assert.throws(() => store.load(file), /unsupported state schema/i);
});

test('state store refuses to write outside its state directory', (t) => {
  const dir = tempDir(t);
  const outside = path.join(os.tmpdir(), 'mtf-outside-state.json');
  const store = createStateStore({ stateDir: dir });
  const state = { schemaVersion: STATE_SCHEMA_VERSION };

  assert.throws(() => store.save(state, outside), /outside.*state directory/i);
});

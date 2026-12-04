import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildMetadataDocument } from '../../src/metadata.js';
import { preflightLocalMetadata } from '../../src/metadata-preflight.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-preflight-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

test('preflightLocalMetadata checks local identity and the remote document', async (t) => {
  const tokenConfigPath = path.join(ROOT, 'token.config.json');
  const metadataPath = path.join(ROOT, 'metadata', 'token.json');
  const local = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  let received;

  const result = await preflightLocalMetadata({
    tokenConfigPath,
    metadataPath,
    preflight: async (options) => {
      received = options;
      return { document: local, sha256: 'a'.repeat(64) };
    },
  });

  assert.equal(result.token.name, 'MtF Coin');
  assert.deepEqual(result.metadata, local);
  assert.equal(result.remote.sha256, 'a'.repeat(64));
  assert.equal(received.metadataUri, result.token.metadataUri);
  assert.deepEqual(received.expectedDocument, local);
  assert.equal(received.token.name, 'MtF Coin');
});

test('preflightLocalMetadata rejects stale local metadata before fetching', async (t) => {
  const dir = tempDir(t);
  const tokenConfigPath = path.join(ROOT, 'token.config.json');
  const token = JSON.parse(fs.readFileSync(tokenConfigPath, 'utf8'));
  const stale = buildMetadataDocument(token);
  stale.description = `${stale.description} (stale)`;
  const metadataPath = path.join(dir, 'token.json');
  writeJson(metadataPath, stale);
  let called = false;

  await assert.rejects(
    preflightLocalMetadata({
      tokenConfigPath,
      metadataPath,
      preflight: async () => {
        called = true;
      },
    }),
    /stale.*metadata:build/i,
  );
  assert.equal(called, false);
});

test('preflightLocalMetadata rejects a local document that does not match token.config.json', async (t) => {
  const dir = tempDir(t);
  const tokenConfigPath = path.join(ROOT, 'token.config.json');
  const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'metadata', 'token.json'), 'utf8'));
  local.name = 'Wrong Name';
  const metadataPath = path.join(dir, 'token.json');
  writeJson(metadataPath, local);

  await assert.rejects(
    preflightLocalMetadata({
      tokenConfigPath,
      metadataPath,
      preflight: async () => {
        throw new Error('should not be called');
      },
    }),
    /metadata name must be/,
  );
});

test('preflightLocalMetadata surfaces remote fetch failures', async (t) => {
  await assert.rejects(
    preflightLocalMetadata({
      tokenConfigPath: path.join(ROOT, 'token.config.json'),
      metadataPath: path.join(ROOT, 'metadata', 'token.json'),
      preflight: async () => {
        throw new Error('metadata request failed with HTTP 404');
      },
    }),
    /HTTP 404/,
  );
});

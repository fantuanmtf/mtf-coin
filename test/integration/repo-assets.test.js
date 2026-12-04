import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildMetadataDocument,
  metadataHash,
  validateMetadataDocument,
} from '../../src/metadata.js';
import { loadConfig } from '../../src/config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('token config, metadata and logo are one consistent launch identity', () => {
  const tokenConfigPath = path.join(ROOT, 'token.config.json');
  assert.equal(fs.existsSync(tokenConfigPath), true, 'token.config.json is missing');

  const config = loadConfig({
    argv: ['node', 'create-token.js', '--dry-run'],
    env: {},
    cwd: ROOT,
    tokenConfigPath,
    keypairFactory: () => ({
      publicKey: { toBase58: () => '11111111111111111111111111111111' },
      secretKey: new Uint8Array(64),
    }),
  });

  assert.equal(config.name, 'MtF Coin');
  assert.equal(config.symbol, 'MTF');
  assert.equal(config.decimals, 6);
  assert.equal(config.supply, '1000000000');
  assert.equal(
    config.metadataUri,
    'https://fantuanmtf.github.io/mtf-coin/metadata/token.json',
  );
  assert.equal(
    config.token.image,
    'https://fantuanmtf.github.io/mtf-coin/assets/logo-512.png',
  );
  assert.equal(
    fs.existsSync(path.join(ROOT, '.nojekyll')),
    true,
    '.nojekyll is required so GitHub Pages serves the metadata files as-is',
  );

  const metadataPath = path.join(ROOT, 'metadata', 'token.json');
  assert.equal(fs.existsSync(metadataPath), true, 'metadata/token.json is missing');
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  assert.equal(metadataHash(metadata), metadataHash(buildMetadataDocument(config.token)));
  assert.equal(validateMetadataDocument(metadata, config.token), true);

  const svgPath = path.join(ROOT, 'assets', 'logo.svg');
  assert.equal(fs.existsSync(svgPath), true, 'assets/logo.svg is missing');
  const svg = fs.readFileSync(svgPath, 'utf8');
  assert.match(svg, /<svg\b/);
  assert.doesNotMatch(svg, /example\.com/);

  const pngPath = path.join(ROOT, 'assets', 'logo-512.png');
  assert.equal(fs.existsSync(pngPath), true, 'assets/logo-512.png is missing');
  const png = fs.readFileSync(pngPath);
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(png.readUInt32BE(16), 512);
  assert.equal(png.readUInt32BE(20), 512);
  assert.ok(png.length < 1024 * 1024, 'logo PNG should stay below 1 MiB');
});

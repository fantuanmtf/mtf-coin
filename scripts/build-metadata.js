#!/usr/bin/env node
/**
 * Generate the public Metaplex metadata document from token.config.json.
 *
 * The config is the single source of truth for name, symbol, decimals, supply,
 * image and description. `--check` fails when metadata/token.json is stale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildMetadataDocument,
  loadTokenConfig,
  metadataHash,
} from '../src/metadata.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'token.config.json');
const METADATA_PATH = path.join(ROOT, 'metadata', 'token.json');
const checkOnly = process.argv.includes('--check');

function main() {
  const token = loadTokenConfig(CONFIG_PATH);
  const document = buildMetadataDocument(token);
  const contents = `${JSON.stringify(document, null, 2)}\n`;
  const hash = metadataHash(document);

  if (checkOnly) {
    let current;
    try {
      current = fs.readFileSync(METADATA_PATH, 'utf8');
    } catch (error) {
      throw new Error(`unable to read ${METADATA_PATH}: ${error.message}`);
    }
    if (current !== contents) {
      throw new Error(
        'metadata/token.json is stale; run `npm run metadata:build` and commit the result',
      );
    }
    console.log(`metadata/token.json is current (sha256 ${hash})`);
    return;
  }

  fs.mkdirSync(path.dirname(METADATA_PATH), { recursive: true });
  const temporaryPath = `${METADATA_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(temporaryPath, contents, { encoding: 'utf8', mode: 0o644 });
  fs.renameSync(temporaryPath, METADATA_PATH);
  console.log(`wrote ${path.relative(ROOT, METADATA_PATH)} for ${token.name} (${token.symbol})`);
  console.log(`sha256 ${hash}`);
}

try {
  main();
} catch (error) {
  console.error(`metadata build failed: ${error.message}`);
  process.exitCode = 1;
}

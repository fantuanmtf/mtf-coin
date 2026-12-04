import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { preflightLocalMetadata } from '../src/metadata-preflight.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  const result = await preflightLocalMetadata({
    tokenConfigPath: path.join(ROOT, 'token.config.json'),
    metadataPath: path.join(ROOT, 'metadata', 'token.json'),
  });

  console.log('metadata preflight OK');
  console.log(`uri: ${result.token.metadataUri}`);
  console.log(`sha256: ${result.remote.sha256}`);
} catch (error) {
  console.error(`metadata preflight FAILED: ${error.message}`);
  process.exitCode = 1;
}

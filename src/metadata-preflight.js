import fs from 'node:fs';

import {
  buildMetadataDocument,
  loadTokenConfig,
  metadataHash,
  preflightMetadata,
  validateMetadataDocument,
} from './metadata.js';

export async function preflightLocalMetadata({
  tokenConfigPath,
  metadataPath,
  preflight = preflightMetadata,
} = {}) {
  const token = loadTokenConfig(tokenConfigPath);

  let raw;
  try {
    raw = fs.readFileSync(metadataPath, 'utf8');
  } catch (error) {
    throw new Error(`unable to read generated metadata at ${metadataPath}: ${error.message}`);
  }

  let metadata;
  try {
    metadata = JSON.parse(raw);
  } catch {
    throw new Error(`generated metadata at ${metadataPath} is not valid JSON`);
  }

  validateMetadataDocument(metadata, token);

  const expected = buildMetadataDocument(token);
  if (metadataHash(metadata) !== metadataHash(expected)) {
    throw new Error(
      `${metadataPath} is stale; run \`npm run metadata:build\` and commit the result`,
    );
  }

  const remote = await preflight({
    token,
    expectedDocument: metadata,
    metadataUri: token.metadataUri,
  });

  return { token, metadata, remote };
}

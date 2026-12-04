import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertHttpsUrl,
  buildMetadataDocument,
  canonicalJson,
  computeRawSupply,
  imageTypeForUrl,
  metadataHash,
  normalizeTokenConfig,
  preflightMetadata,
  validateMetadataDocument,
} from '../../src/metadata.js';

const VALID = Object.freeze({
  name: 'MtF Coin',
  symbol: 'MTF',
  decimals: 6,
  supply: '1000000000',
  description: 'A trans meme coin for tipping. No intrinsic value, no promises.',
  image: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/assets/logo-512.png',
  externalUrl: 'https://github.com/fantuanmtf/mtf-coin',
  metadataUri: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/metadata/token.json',
});

function response(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => body,
  };
}

test('normalizeTokenConfig returns canonical token fields', () => {
  const token = normalizeTokenConfig(VALID);

  assert.equal(token.name, 'MtF Coin');
  assert.equal(token.symbol, 'MTF');
  assert.equal(token.decimals, 6);
  assert.equal(token.supply, '1000000000');
  assert.equal(token.imageType, 'image/png');
  assert.equal(token.externalUrl, VALID.externalUrl);
  assert.equal(token.metadataUri, VALID.metadataUri);
});

test('normalizeTokenConfig rejects a name longer than 32 UTF-8 bytes', () => {
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, name: 'é'.repeat(17) }),
    /name.*32.*bytes/i,
  );
});

test('normalizeTokenConfig rejects a symbol longer than 10 UTF-8 bytes', () => {
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, symbol: 'A'.repeat(11) }),
    /symbol.*10.*bytes/i,
  );
});

test('normalizeTokenConfig rejects invalid decimals and supply values', () => {
  assert.throws(() => normalizeTokenConfig({ ...VALID, decimals: 10 }), /decimals/i);
  assert.throws(() => normalizeTokenConfig({ ...VALID, decimals: 1.5 }), /decimals/i);
  assert.throws(() => normalizeTokenConfig({ ...VALID, supply: '0' }), /supply/i);
  assert.throws(() => normalizeTokenConfig({ ...VALID, supply: '1e9' }), /supply/i);
  assert.throws(() => normalizeTokenConfig({ ...VALID, supply: '-1' }), /supply/i);
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, supply: '18446744073709551616' }),
    /supply/i,
  );
});

test('computeRawSupply rejects a supply that overflows u64 after decimals', () => {
  assert.equal(computeRawSupply('1000000000', 6), 1_000_000_000_000_000n);
  assert.throws(
    () => computeRawSupply('18446744073709551615', 1),
    /u64|overflow/i,
  );
});

test('normalizeTokenConfig requires HTTPS metadata and image URLs', () => {
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, metadataUri: 'http://example.com/token.json' }),
    /HTTPS/i,
  );
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, image: 'http://example.com/logo.png' }),
    /HTTPS/i,
  );
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, externalUrl: 'http://example.com' }),
    /HTTPS/i,
  );
});

test('assertHttpsUrl rejects embedded credentials', () => {
  assert.throws(
    () => assertHttpsUrl('https://user:secret@example.com/token.json', 'metadataUri'),
    /credentials/i,
  );
});

test('normalizeTokenConfig rejects unsupported image extensions', () => {
  assert.throws(
    () => normalizeTokenConfig({ ...VALID, image: 'https://example.com/logo.exe' }),
    /image/i,
  );
});

test('imageTypeForUrl maps supported image extensions', () => {
  assert.equal(imageTypeForUrl('https://example.com/a.png'), 'image/png');
  assert.equal(imageTypeForUrl('https://example.com/a.JPG'), 'image/jpeg');
  assert.equal(imageTypeForUrl('https://example.com/a.svg'), 'image/svg+xml');
  assert.throws(() => imageTypeForUrl('https://example.com/a.txt'), /image/i);
});

test('buildMetadataDocument creates a Metaplex-compatible document', () => {
  const token = normalizeTokenConfig(VALID);
  const document = buildMetadataDocument(token);

  assert.deepEqual(document, {
    name: 'MtF Coin',
    symbol: 'MTF',
    description: VALID.description,
    image: VALID.image,
    external_url: VALID.externalUrl,
    properties: {
      files: [{ uri: VALID.image, type: 'image/png' }],
      category: 'image',
    },
  });
});

test('buildMetadataDocument omits an empty external_url', () => {
  const token = normalizeTokenConfig({ ...VALID, externalUrl: undefined });
  assert.equal(buildMetadataDocument(token).external_url, '');
});

test('canonical JSON and metadata hash are stable across key order', () => {
  const left = { b: 2, a: { d: 4, c: 3 } };
  const right = { a: { c: 3, d: 4 }, b: 2 };

  assert.equal(canonicalJson(left), canonicalJson(right));
  assert.match(metadataHash(left), /^[a-f0-9]{64}$/);
  assert.equal(metadataHash(left), metadataHash(right));
});

test('validateMetadataDocument checks name, symbol, image and file list', () => {
  const token = normalizeTokenConfig(VALID);
  const document = buildMetadataDocument(token);

  assert.doesNotThrow(() => validateMetadataDocument(document, token));

  assert.throws(
    () => validateMetadataDocument({ ...document, name: 'Wrong' }, token),
    /name/i,
  );
  assert.throws(
    () => validateMetadataDocument({ ...document, symbol: 'WRONG' }, token),
    /symbol/i,
  );
  assert.throws(
    () => validateMetadataDocument({ ...document, image: 'https://example.com/other.png' }, token),
    /image/i,
  );
  assert.throws(
    () => validateMetadataDocument({
      ...document,
      properties: { files: [], category: 'image' },
    }, token),
    /files/i,
  );
});

test('preflightMetadata fetches and validates the public JSON', async () => {
  const token = normalizeTokenConfig(VALID);
  const document = buildMetadataDocument(token);
  const result = await preflightMetadata({
    token,
    expectedDocument: document,
    fetchImpl: async () => response(JSON.stringify(document)),
  });

  assert.deepEqual(result.document, document);
  assert.equal(result.sha256, metadataHash(document));
});

test('preflightMetadata rejects a non-HTTPS metadata URI', async () => {
  const token = normalizeTokenConfig(VALID);
  await assert.rejects(
    preflightMetadata({
      token,
      expectedDocument: buildMetadataDocument(token),
      metadataUri: 'http://example.com/token.json',
      fetchImpl: async () => response('{}'),
    }),
    /HTTPS/i,
  );
});

test('preflightMetadata rejects a remote document with a different name', async () => {
  const token = normalizeTokenConfig(VALID);
  const document = { ...buildMetadataDocument(token), name: 'Impostor Coin' };

  await assert.rejects(
    preflightMetadata({
      token,
      expectedDocument: buildMetadataDocument(token),
      fetchImpl: async () => response(JSON.stringify(document)),
    }),
    /name/i,
  );
});

test('preflightMetadata rejects HTTP errors and oversized responses', async () => {
  const token = normalizeTokenConfig(VALID);
  const document = buildMetadataDocument(token);

  await assert.rejects(
    preflightMetadata({
      token,
      expectedDocument: document,
      fetchImpl: async () => response('not found', { status: 404 }),
    }),
    /404/,
  );

  await assert.rejects(
    preflightMetadata({
      token,
      expectedDocument: document,
      fetchImpl: async () => response('{}', {
        headers: { 'content-length': '500000' },
      }),
    }),
    /too large/i,
  );
});

test('preflightMetadata surfaces fetch timeouts as a clear error', async () => {
  const token = normalizeTokenConfig(VALID);
  const document = buildMetadataDocument(token);

  await assert.rejects(
    preflightMetadata({
      token,
      expectedDocument: document,
      fetchImpl: async () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    }),
    /timed out|timeout/i,
  );
});

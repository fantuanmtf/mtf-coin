import { createHash } from 'node:crypto';
import fs from 'node:fs';

export const MAX_NAME_BYTES = 32;
export const MAX_SYMBOL_BYTES = 10;
export const MAX_DESCRIPTION_BYTES = 2000;
export const MAX_METADATA_BYTES = 256 * 1024;
export const MAX_URI_LENGTH = 200;
export const MAX_U64 = (1n << 64n) - 1n;

const IMAGE_TYPES = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['avif', 'image/avif'],
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, field, { min = 1, max } = {}) {
  if (typeof value !== 'string') {
    throw new Error(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < min) {
    throw new Error(`${field} must not be empty`);
  }
  if (max !== undefined && Buffer.byteLength(trimmed, 'utf8') > max) {
    throw new Error(`${field} must be at most ${max} UTF-8 bytes`);
  }
  return trimmed;
}

export function assertHttpsUrl(value, field) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} must be a valid URL`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`${field} must use HTTPS`);
  }
  if (url.username || url.password) {
    throw new Error(`${field} must not contain credentials`);
  }
  return value;
}

export function imageTypeForUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('image must be a valid URL');
  }
  const extension = url.pathname.split('.').pop()?.toLowerCase();
  const type = IMAGE_TYPES.get(extension);
  if (!type) {
    throw new Error(`Unsupported image extension for ${value}`);
  }
  return type;
}

export function computeRawSupply(supply, decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 9) {
    throw new Error('decimals must be an integer between 0 and 9');
  }

  let base;
  try {
    base = BigInt(supply);
  } catch {
    throw new Error('supply must be a positive integer');
  }

  if (base <= 0n) {
    throw new Error('supply must be a positive integer');
  }
  if (base > MAX_U64) {
    throw new Error('supply must fit in an unsigned 64-bit integer');
  }

  const raw = base * 10n ** BigInt(decimals);
  if (raw > MAX_U64) {
    throw new Error('supply overflows u64 after applying decimals');
  }
  return raw;
}

export function normalizeTokenConfig(raw) {
  if (!isObject(raw)) {
    throw new Error('token config must be an object');
  }

  const name = requireString(raw.name, 'name', { max: MAX_NAME_BYTES });
  const symbol = requireString(raw.symbol, 'symbol', { max: MAX_SYMBOL_BYTES });
  const description = requireString(raw.description, 'description', {
    max: MAX_DESCRIPTION_BYTES,
  });

  if (!Number.isInteger(raw.decimals) || raw.decimals < 0 || raw.decimals > 9) {
    throw new Error('decimals must be an integer between 0 and 9');
  }

  const supply = requireString(String(raw.supply ?? ''), 'supply', { max: 20 });
  if (!/^[1-9]\d*$/.test(supply)) {
    throw new Error('supply must be a positive integer');
  }
  computeRawSupply(supply, raw.decimals);

  const image = assertHttpsUrl(requireString(raw.image, 'image'), 'image');
  const imageType = imageTypeForUrl(image);

  let externalUrl = '';
  if (raw.externalUrl !== undefined && raw.externalUrl !== null && raw.externalUrl !== '') {
    externalUrl = assertHttpsUrl(
      requireString(raw.externalUrl, 'externalUrl'),
      'externalUrl',
    );
  }

  const metadataUri = assertHttpsUrl(
    requireString(raw.metadataUri, 'metadataUri'),
    'metadataUri',
  );
  if (metadataUri.length > MAX_URI_LENGTH) {
    throw new Error(`metadataUri must be at most ${MAX_URI_LENGTH} characters`);
  }

  return {
    name,
    symbol,
    decimals: raw.decimals,
    supply,
    description,
    image,
    imageType,
    externalUrl,
    metadataUri,
  };
}

export function buildMetadataDocument(token) {
  const imageType = token.imageType || imageTypeForUrl(token.image);
  return {
    name: token.name,
    symbol: token.symbol,
    description: token.description,
    image: token.image,
    external_url: token.externalUrl || '',
    properties: {
      files: [{ uri: token.image, type: imageType }],
      category: 'image',
    },
  };
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function metadataHash(document) {
  return createHash('sha256').update(canonicalJson(document)).digest('hex');
}

export function validateMetadataDocument(document, token) {
  if (!isObject(document)) {
    throw new Error('metadata document must be an object');
  }
  if (document.name !== token.name) {
    throw new Error(`metadata name must be ${JSON.stringify(token.name)}`);
  }
  if (document.symbol !== token.symbol) {
    throw new Error(`metadata symbol must be ${JSON.stringify(token.symbol)}`);
  }
  if (document.image !== token.image) {
    throw new Error(`metadata image must be ${JSON.stringify(token.image)}`);
  }
  if (typeof document.description !== 'string' || document.description.trim() === '') {
    throw new Error('metadata description must not be empty');
  }

  const files = document.properties?.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('metadata properties.files must contain the token image');
  }
  if (!files.some((file) => file && file.uri === token.image)) {
    throw new Error('metadata properties.files must contain the token image');
  }
  return true;
}

export async function preflightMetadata({
  token,
  expectedDocument,
  metadataUri = token.metadataUri,
  fetchImpl = fetch,
  timeoutMs = 8000,
  maxBytes = MAX_METADATA_BYTES,
}) {
  assertHttpsUrl(metadataUri, 'metadataUri');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response;
    try {
      response = await fetchImpl(metadataUri, {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });
    } catch (error) {
      if (controller.signal.aborted || error.name === 'TimeoutError' || error.name === 'AbortError') {
        throw new Error(`metadata request timed out after ${timeoutMs} ms`);
      }
      throw error;
    }

    if (!response.ok) {
      throw new Error(`metadata request failed with HTTP ${response.status}`);
    }

    const declaredLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error(`metadata document is too large (limit ${maxBytes} bytes)`);
    }

    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`metadata document is too large (limit ${maxBytes} bytes)`);
    }

    let document;
    try {
      document = JSON.parse(text);
    } catch {
      throw new Error('metadata document is not valid JSON');
    }

    validateMetadataDocument(document, token);

    const sha256 = metadataHash(document);
    if (expectedDocument && sha256 !== metadataHash(expectedDocument)) {
      throw new Error('metadata document does not match token.config.json');
    }

    return { document, sha256 };
  } finally {
    clearTimeout(timer);
  }
}

export function loadTokenConfig(path, { fsImpl = fs } = {}) {
  let raw;
  try {
    raw = fsImpl.readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`unable to read token config at ${path}: ${error.message}`);
  }
  try {
    return normalizeTokenConfig(JSON.parse(raw));
  } catch (error) {
    throw new Error(`invalid token config at ${path}: ${error.message}`);
  }
}

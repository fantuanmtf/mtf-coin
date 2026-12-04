import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STATE_SCHEMA_VERSION = 1;

const PUBLIC_RPC_HOSTS = new Set([
  'api.mainnet-beta.solana.com',
  'api.devnet.solana.com',
  'api.testnet.solana.com',
]);

function safeUrl(url) {
  const pathname = url.pathname === '/' ? '' : url.pathname;
  return `${url.origin}${pathname}`;
}

function isLoopbackHost(hostname) {
  return ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(
    hostname.toLowerCase(),
  );
}

export function redactRpcUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid RPC URL: ${value}`);
  }

  const local = isLoopbackHost(url.hostname);
  const publicCluster =
    !local &&
    PUBLIC_RPC_HOSTS.has(url.hostname.toLowerCase()) &&
    url.pathname === '/' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash;

  if (local || publicCluster) {
    return {
      url: safeUrl(url),
      host: url.host,
      custom: false,
      local,
    };
  }

  return {
    url: null,
    host: null,
    custom: true,
    local: false,
  };
}

export function createDeploymentId({
  cluster,
  now = new Date(),
  randomHex = randomBytes(3).toString('hex'),
}) {
  const iso = now.toISOString();
  const date = iso.slice(0, 10).replaceAll('-', '');
  const time = iso.slice(11, 19).replaceAll(':', '');
  const safeCluster = String(cluster || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown';
  return `${safeCluster}-${date}-${time}-${randomHex}`;
}

function assertInsideStateDir(stateDir, filePath) {
  const relative = path.relative(stateDir, filePath);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`refusing to write outside the state directory: ${filePath}`);
  }
}

function writeNewFile(fsImpl, filePath, contents, mode) {
  fsImpl.writeFileSync(filePath, contents, {
    encoding: 'utf8',
    mode,
    flag: 'wx',
  });
}

export function createStateStore({
  stateDir = 'deployments',
  fsImpl = fs,
  now = () => new Date(),
  randomHex = () => randomBytes(3).toString('hex'),
} = {}) {
  const resolvedStateDir = path.resolve(stateDir);

  return {
    stateDir: resolvedStateDir,

    create(initialState, { id, now: createdAt } = {}) {
      fsImpl.mkdirSync(resolvedStateDir, { recursive: true, mode: 0o700 });
      try {
        fsImpl.chmodSync(resolvedStateDir, 0o700);
      } catch {
        // A filesystem without POSIX modes is still usable; the file mode is
        // checked below when the platform supports it.
      }

      const deploymentId = id || createDeploymentId({
        cluster: initialState?.cluster,
        now: createdAt || now(),
        randomHex: randomHex(),
      });

      if (!/^[a-z0-9-]+$/.test(deploymentId)) {
        throw new Error(`invalid deployment state id: ${deploymentId}`);
      }

      const filePath = path.join(resolvedStateDir, `${deploymentId}.json`);
      assertInsideStateDir(resolvedStateDir, filePath);

      const timestamp = (createdAt || now()).toISOString();
      const state = {
        ...initialState,
        schemaVersion: STATE_SCHEMA_VERSION,
        createdAt: initialState?.createdAt || timestamp,
        updatedAt: timestamp,
      };

      try {
        writeNewFile(fsImpl, filePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
      } catch (error) {
        if (error.code === 'EEXIST') {
          throw new Error(`deployment state already exists: ${filePath}`);
        }
        throw error;
      }

      return { state, path: filePath };
    },

    save(state, filePath, { now: savedAt } = {}) {
      const resolvedPath = path.resolve(filePath);
      assertInsideStateDir(resolvedStateDir, resolvedPath);

      state.updatedAt = (savedAt || now()).toISOString();
      const contents = `${JSON.stringify(state, null, 2)}\n`;
      const temporaryPath = `${resolvedPath}.tmp-${process.pid}-${randomHex()}`;

      try {
        const fd = fsImpl.openSync(temporaryPath, 'wx', 0o600);
        try {
          fsImpl.writeSync(fd, contents);
          fsImpl.fsyncSync(fd);
        } finally {
          fsImpl.closeSync(fd);
        }
        fsImpl.renameSync(temporaryPath, resolvedPath);
      } catch (error) {
        try {
          fsImpl.unlinkSync(temporaryPath);
        } catch {
          // Best-effort cleanup; the original error is more useful.
        }
        throw error;
      }

      return state;
    },

    load(filePath) {
      const resolvedPath = path.resolve(filePath);
      assertInsideStateDir(resolvedStateDir, resolvedPath);

      let raw;
      try {
        raw = fsImpl.readFileSync(resolvedPath, 'utf8');
      } catch (error) {
        throw new Error(`unable to read deployment state at ${resolvedPath}: ${error.message}`);
      }

      let state;
      try {
        state = JSON.parse(raw);
      } catch {
        throw new Error(`invalid state JSON at ${resolvedPath}`);
      }

      if (state?.schemaVersion !== STATE_SCHEMA_VERSION) {
        throw new Error(
          `unsupported state schema ${state?.schemaVersion}; expected ${STATE_SCHEMA_VERSION}`,
        );
      }
      return state;
    },
  };
}

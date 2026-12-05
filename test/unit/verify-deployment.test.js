import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@solana/web3.js';

import { deployToken } from '../../src/deploy/engine.js';
import { GENESIS_HASHES } from '../../src/network.js';
import { createStateStore } from '../../src/state.js';
import { verifyDeployment } from '../../src/verify-deployment.js';
import { createFakeChain } from '../helpers/fake-chain.js';

const METADATA_SHA256 = 'a'.repeat(64);
const SILENT = { info() {} };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig() {
  const payer = Keypair.generate();
  const recipient = Keypair.generate();
  return {
    cluster: 'devnet',
    rpcUrl: 'https://api.devnet.solana.com',
    payer: payer.publicKey.toBase58(),
    recipient: recipient.publicKey.toBase58(),
    updateAuthority: recipient.publicKey.toBase58(),
    keypair: payer,
    decimals: 6,
    supply: '1000',
    metadataUri: 'https://example.com/meta.json',
    revokeMintAuthority: true,
    revokeFreezeAuthority: true,
    immutableMetadata: false,
    token: {
      name: 'MtF Coin',
      symbol: 'MTF',
      image: 'https://example.com/logo.png',
    },
  };
}

async function setup(t) {
  const dir = tempDir(t);
  const config = makeConfig();
  const chain = createFakeChain();
  const store = createStateStore({ stateDir: dir });
  const { state, path: statePath } = await deployToken({
    config,
    chain,
    store,
    metadataSha256: METADATA_SHA256,
    deploymentId: 'devnet-test',
    logger: SILENT,
  });
  return { config, chain, store, state, statePath };
}

function fakeConnection(
  state,
  { genesisHash = GENESIS_HASHES.devnet, missing = new Set() } = {},
) {
  const calls = [];
  return {
    calls,
    async getGenesisHash() {
      return genesisHash;
    },
    async getTransaction(signature) {
      calls.push(signature);
      if (missing.has(signature)) {
        return null;
      }
      return {
        slot: 42,
        meta: { err: null, logMessages: ['ok'] },
      };
    },
    signatures: Object.values(state.signatures),
  };
}

test('verifies a complete deployment and every recorded transaction', async (t) => {
  const { state, statePath, chain } = await setup(t);
  const connection = fakeConnection(state);

  const result = await verifyDeployment({
    statePath,
    env: {},
    connectionFactory: () => connection,
    chainFactory: () => chain,
    logger: SILENT,
  });

  assert.equal(result.statePath, statePath);
  assert.equal(result.state.status, 'complete');
  assert.equal(result.network.actualCluster, 'devnet');
  assert.equal(result.rpcUrl, 'https://api.devnet.solana.com');
  assert.equal(result.transactions.length, 6);
  assert.ok(result.transactions.every((tx) => tx.found && tx.err === null));
  assert.deepEqual(connection.calls.sort(), Object.values(state.signatures).sort());
});

test('refuses to verify a deployment that is not complete', async (t) => {
  const { state, statePath, store, chain } = await setup(t);
  state.status = 'failed';
  store.save(state, statePath);

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => chain,
      logger: SILENT,
    }),
    /only complete deployments can be verified/i,
  );
});

test('fails when a recorded transaction is missing on chain', async (t) => {
  const { state, statePath, chain } = await setup(t);
  const missing = new Set(['sig-mint-to']);

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state, { missing }),
      chainFactory: () => chain,
      logger: SILENT,
    }),
    /transaction mintSupply not found/i,
  );
});

test('refuses when the RPC genesis hash does not match the recorded cluster', async (t) => {
  const { state, statePath, chain } = await setup(t);

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () =>
        fakeConnection(state, { genesisHash: GENESIS_HASHES['mainnet-beta'] }),
      chainFactory: () => chain,
      logger: SILENT,
    }),
    /network mismatch: expected devnet but RPC returned mainnet-beta/i,
  );
});

test('requires RPC_URL when the state contains a redacted custom RPC', async (t) => {
  const { state, statePath, store, chain } = await setup(t);
  state.rpc = { url: null, host: null, custom: true, local: false };
  store.save(state, statePath);

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => chain,
      logger: SILENT,
    }),
    /RPC URL was redacted/i,
  );

  const result = await verifyDeployment({
    statePath,
    env: { RPC_URL: 'https://api.devnet.solana.com' },
    connectionFactory: () => fakeConnection(state),
    chainFactory: () => chain,
    logger: SILENT,
  });
  assert.equal(result.rpcUrl, 'https://api.devnet.solana.com');
});

test('accepts a post-inflation supply only with an explicit policy', async (t) => {
  const { state, statePath, chain } = await setup(t);
  await chain.mintTo({ amount: 1_000_000n });

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => chain,
      logger: SILENT,
    }),
    /mint supply mismatch/i,
  );

  const atLeast = await verifyDeployment({
    statePath,
    env: {},
    connectionFactory: () => fakeConnection(state),
    chainFactory: () => chain,
    logger: SILENT,
    allowSupplyIncrease: true,
  });
  assert.equal(atLeast.summary.supplyCheck.mode, 'at-least');
  assert.equal(atLeast.summary.supplyCheck.stateExpectedRaw, '1000000000');
  assert.equal(atLeast.summary.supplyCheck.observedRaw, '1001000000');
  assert.equal(atLeast.summary.supplyCheck.observedUi, '1001');

  const expected = await verifyDeployment({
    statePath,
    env: {},
    connectionFactory: () => fakeConnection(state),
    chainFactory: () => chain,
    logger: SILENT,
    expectedSupply: '1001',
  });
  assert.equal(expected.summary.supplyCheck.mode, 'expected');
  assert.equal(expected.summary.supplyCheck.expectedRaw, '1001000000');

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => chain,
      logger: SILENT,
      expectedSupply: '1000.5',
    }),
    /mint supply mismatch/i,
  );
  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => chain,
      logger: SILENT,
      expectedSupply: '999',
    }),
    /below the deployment state supply/i,
  );
  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => chain,
      logger: SILENT,
      allowSupplyIncrease: true,
      expectedSupply: '1001',
    }),
    /mutually exclusive/i,
  );
});

test('post-inflation verification still checks authorities and ownership', async (t) => {
  const { state, statePath, chain } = await setup(t);
  await chain.mintTo({ amount: 1_000_000n });

  const mint = await chain.getMint({ mint: state.mint });
  const tokenAccount = await chain.getTokenAccount({
    tokenAccount: state.tokenAccount,
  });

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => ({
        ...chain,
        async getMint() {
          return { ...mint, mintAuthority: 'wrong-authority' };
        },
      }),
      logger: SILENT,
      allowSupplyIncrease: true,
    }),
    /mint authority mismatch/i,
  );

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => ({
        ...chain,
        async getTokenAccount() {
          return { ...tokenAccount, owner: 'wrong-owner' };
        },
      }),
      logger: SILENT,
      allowSupplyIncrease: true,
    }),
    /token account owner mismatch/i,
  );

  await assert.rejects(
    verifyDeployment({
      statePath,
      env: {},
      connectionFactory: () => fakeConnection(state),
      chainFactory: () => ({
        ...chain,
        async getTokenAccount() {
          return {
            ...tokenAccount,
            amount: BigInt(mint.supply) + 1n,
          };
        },
      }),
      logger: SILENT,
      allowSupplyIncrease: true,
    }),
    /exceeds the mint supply/i,
  );
});

test('the verify CLI documents and validates the supply policy flags', () => {
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../scripts/verify-deployment.js',
  );
  const help = execFileSync(process.execPath, [script, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--allow-supply-increase/);
  assert.match(help, /--expected-supply/);

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          script,
          'state.json',
          '--allow-supply-increase',
          '--expected-supply',
          '1001',
        ],
        { encoding: 'utf8' },
      ),
    (error) => {
      assert.match(error.stderr, /mutually exclusive/i);
      return true;
    },
  );
});

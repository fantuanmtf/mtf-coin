import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

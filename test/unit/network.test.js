import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GENESIS_HASHES,
  assertExpectedNetwork,
  assertMainnetConfirmation,
  assertRpcTransportSecurity,
  clusterForGenesisHash,
  getGenesisHash,
  isLocalRpcUrl,
  isMainnetGenesis,
} from '../../src/network.js';

const MAINNET = GENESIS_HASHES['mainnet-beta'];
const DEVNET = GENESIS_HASHES.devnet;
const TESTNET = GENESIS_HASHES.testnet;

test('known genesis hashes map to the expected clusters', () => {
  assert.equal(clusterForGenesisHash(MAINNET), 'mainnet-beta');
  assert.equal(clusterForGenesisHash(DEVNET), 'devnet');
  assert.equal(clusterForGenesisHash(TESTNET), 'testnet');
  assert.equal(clusterForGenesisHash('not-a-real-hash'), 'unknown');
});

test('isMainnetGenesis only accepts the mainnet genesis hash', () => {
  assert.equal(isMainnetGenesis(MAINNET), true);
  assert.equal(isMainnetGenesis(DEVNET), false);
  assert.equal(isMainnetGenesis(undefined), false);
});

test('isLocalRpcUrl recognises loopback hosts only', () => {
  assert.equal(isLocalRpcUrl('http://127.0.0.1:8899'), true);
  assert.equal(isLocalRpcUrl('http://localhost:8899'), true);
  assert.equal(isLocalRpcUrl('http://[::1]:8899'), true);
  assert.equal(isLocalRpcUrl('https://api.devnet.solana.com'), false);
  assert.equal(isLocalRpcUrl('not a url'), false);
});

test('assertExpectedNetwork accepts matching devnet and mainnet hashes', () => {
  assert.deepEqual(
    assertExpectedNetwork({
      expectedCluster: 'devnet',
      genesisHash: DEVNET,
      rpcUrl: 'https://api.devnet.solana.com',
    }),
    { actualCluster: 'devnet', isMainnet: false, isLocal: false },
  );

  assert.deepEqual(
    assertExpectedNetwork({
      expectedCluster: 'mainnet-beta',
      genesisHash: MAINNET,
      rpcUrl: 'https://api.mainnet-beta.solana.com',
    }),
    { actualCluster: 'mainnet-beta', isMainnet: true, isLocal: false },
  );
});

test('assertExpectedNetwork refuses a custom mainnet RPC labelled devnet', () => {
  assert.throws(
    () => assertExpectedNetwork({
      expectedCluster: 'devnet',
      genesisHash: MAINNET,
      rpcUrl: 'https://rpc.example.com/secret-key',
    }),
    /expected devnet.*mainnet-beta/i,
  );
});

test('assertExpectedNetwork refuses a mainnet RPC labelled local', () => {
  assert.throws(
    () => assertExpectedNetwork({
      expectedCluster: 'local',
      genesisHash: MAINNET,
      rpcUrl: 'http://127.0.0.1:8899',
    }),
    /local.*mainnet/i,
  );
});

test('assertExpectedNetwork refuses an unknown genesis hash', () => {
  assert.throws(
    () => assertExpectedNetwork({
      expectedCluster: 'devnet',
      genesisHash: 'unknown-hash',
      rpcUrl: 'https://api.devnet.solana.com',
    }),
    /unrecognized genesis hash/i,
  );
});

test('assertExpectedNetwork allows an unknown local genesis hash only on loopback', () => {
  assert.deepEqual(
    assertExpectedNetwork({
      expectedCluster: 'local',
      genesisHash: 'local-ledger-hash',
      rpcUrl: 'http://127.0.0.1:8899',
    }),
    { actualCluster: 'local', isMainnet: false, isLocal: true },
  );

  assert.throws(
    () => assertExpectedNetwork({
      expectedCluster: 'local',
      genesisHash: 'local-ledger-hash',
      rpcUrl: 'https://rpc.example.com',
    }),
    /local.*loopback|127\.0\.0\.1/i,
  );
});

test('assertMainnetConfirmation requires I_MEAN_MAINNET=yes for mainnet', () => {
  assert.throws(
    () => assertMainnetConfirmation({ genesisHash: MAINNET, iMeanMainnet: 'no' }),
    /I_MEAN_MAINNET/,
  );
  assert.throws(
    () => assertMainnetConfirmation({ genesisHash: MAINNET }),
    /I_MEAN_MAINNET/,
  );
  assert.doesNotThrow(() =>
    assertMainnetConfirmation({ genesisHash: MAINNET, iMeanMainnet: 'yes' }),
  );
  assert.doesNotThrow(() =>
    assertMainnetConfirmation({ genesisHash: DEVNET, iMeanMainnet: 'no' }),
  );
});

test('getGenesisHash delegates to the connection', async () => {
  const connection = {
    getGenesisHash: async () => DEVNET,
  };
  assert.equal(await getGenesisHash(connection), DEVNET);
});

test('assertRpcTransportSecurity requires HTTPS except for loopback validators', () => {
  assert.doesNotThrow(() =>
    assertRpcTransportSecurity('https://api.devnet.solana.com'),
  );
  assert.doesNotThrow(() =>
    assertRpcTransportSecurity('http://127.0.0.1:8899'),
  );
  assert.doesNotThrow(() =>
    assertRpcTransportSecurity('http://localhost:8899'),
  );
  assert.throws(
    () => assertRpcTransportSecurity('http://rpc.example.com'),
    /HTTPS/i,
  );
  assert.throws(
    () => assertRpcTransportSecurity('https://user:pass@rpc.example.com'),
    /credentials/i,
  );
  assert.throws(
    () => assertRpcTransportSecurity('not a url'),
    /invalid RPC URL/i,
  );
});

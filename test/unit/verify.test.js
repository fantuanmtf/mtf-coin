import assert from 'node:assert/strict';
import test from 'node:test';

import { Keypair } from '@solana/web3.js';

import {
  buildVerificationConfig,
  resolveVerificationRpc,
} from '../../src/verify.js';

function state(overrides = {}) {
  return {
    schemaVersion: 1,
    status: 'complete',
    cluster: 'devnet',
    rpc: {
      url: 'https://api.devnet.solana.com',
      custom: false,
      local: false,
    },
    payer: '11111111111111111111111111111111',
    recipient: 'SysvarRent11111111111111111111111111111111',
    updateAuthority: 'SysvarRent11111111111111111111111111111111',
    token: {
      name: 'MtF Coin',
      symbol: 'MTF',
      decimals: 6,
      supply: '1000000000',
      metadataUri: 'https://example.com/token.json',
      metadataSha256: 'a'.repeat(64),
      image: 'https://example.com/logo.png',
    },
    ...overrides,
  };
}

test('resolveVerificationRpc uses the public RPC recorded in state', () => {
  assert.equal(
    resolveVerificationRpc(state(), {}),
    'https://api.devnet.solana.com',
  );
});

test('resolveVerificationRpc refuses a redacted custom RPC without RPC_URL', () => {
  const redacted = state({
    rpc: { url: null, custom: true, local: false },
  });
  assert.throws(
    () => resolveVerificationRpc(redacted, {}),
    /RPC URL was redacted.*RPC_URL/,
  );
});

test('resolveVerificationRpc lets RPC_URL override the recorded endpoint', () => {
  assert.equal(
    resolveVerificationRpc(state(), { RPC_URL: 'http://127.0.0.1:8899' }),
    'http://127.0.0.1:8899',
  );
});

test('buildVerificationConfig reconstructs the verification config', () => {
  const keypair = Keypair.generate();
  const config = buildVerificationConfig(state(), {
    rpcUrl: 'https://api.devnet.solana.com',
    keypair,
  });

  assert.equal(config.cluster, 'devnet');
  assert.equal(config.payer, '11111111111111111111111111111111');
  assert.equal(config.recipient, 'SysvarRent11111111111111111111111111111111');
  assert.equal(config.decimals, 6);
  assert.equal(config.supply, '1000000000');
  assert.equal(config.metadataUri, 'https://example.com/token.json');
  assert.equal(config.keypair, keypair);
  assert.equal(config.token.name, 'MtF Coin');
});

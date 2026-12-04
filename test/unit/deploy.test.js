import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';

import {
  STEP_NAMES,
  deployToken,
  verifyState,
} from '../../src/deploy/engine.js';
import { createStateStore } from '../../src/state.js';
import { createFakeChain } from '../helpers/fake-chain.js';

const METADATA_SHA256 = 'a'.repeat(64);
const SILENT = { info() {} };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-deploy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeConfig({
  payer,
  recipient,
  revokeMintAuthority = true,
  revokeFreezeAuthority = true,
  immutableMetadata = false,
} = {}) {
  return {
    cluster: 'devnet',
    rpcUrl: 'https://api.devnet.solana.com',
    payer: payer.publicKey.toBase58(),
    recipient: recipient.publicKey.toBase58(),
    updateAuthority: recipient.publicKey.toBase58(),
    keypair: payer,
    token: {
      name: 'MtF Coin',
      symbol: 'MTF',
      image: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/assets/logo-512.png',
    },
    decimals: 6,
    supply: '1000',
    metadataUri: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/metadata/token.json',
    revokeMintAuthority,
    revokeFreezeAuthority,
    immutableMetadata,
  };
}

function setup(t, options = {}) {
  const dir = tempDir(t);
  const payer = Keypair.generate();
  const recipient = options.recipient || Keypair.generate();
  const mintKeypair = Keypair.generate();
  const config = makeConfig({ payer, recipient, ...options });
  const store = createStateStore({ stateDir: dir });

  return {
    dir,
    payer,
    recipient,
    mintKeypair,
    config,
    store,
    run(chain, overrides = {}) {
      return deployToken({
        config,
        chain,
        store,
        metadataSha256: METADATA_SHA256,
        mintKeypairFactory: () => mintKeypair,
        logger: SILENT,
        ...overrides,
      });
    },
  };
}

test('deployToken runs every step and writes a redacted complete state', async (t) => {
  const s = setup(t);
  const chain = createFakeChain();
  const { state, path: statePath } = await s.run(chain);

  assert.equal(state.status, 'complete');
  assert.equal(state.mint, s.mintKeypair.publicKey.toBase58());
  assert.equal(state.tokenAccount, chain.snapshot().tokenAccount.address);
  assert.equal(state.metadata, chain.snapshot().metadata.address);
  assert.equal(state.signatures.createMint, 'sig-create-mint');
  assert.equal(state.signatures.createTokenAccount, 'sig-create-token-account');
  assert.equal(state.signatures.mintSupply, 'sig-mint-to');
  assert.equal(state.signatures.createMetadata, 'sig-create-metadata');
  assert.deepEqual(state.expectedAuthorities, { mint: null, freeze: null });
  assert.equal(state.immutableMetadata, false);
  assert.deepEqual(state.rpc, {
    url: 'https://api.devnet.solana.com',
    host: 'api.devnet.solana.com',
    custom: false,
    local: false,
  });

  for (const step of STEP_NAMES) {
    assert.equal(state.steps[step], 'done');
  }

  const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(onDisk.schemaVersion, 1);
  assert.equal(onDisk.status, 'complete');
  assert.equal(onDisk.token.metadataSha256, METADATA_SHA256);
  assert.doesNotMatch(JSON.stringify(onDisk), /secretKey|keypair\.json/i);
});

test('deployToken resumes after a failed mint without creating a second mint', async (t) => {
  const s = setup(t);
  const chain = createFakeChain({ failAt: 'mintSupply' });

  await assert.rejects(s.run(chain), /simulated mintSupply failure/);

  const failed = s.store.load(
    path.join(s.store.stateDir, fs.readdirSync(s.store.stateDir)[0]),
  );
  assert.equal(failed.status, 'failed');
  assert.equal(failed.steps.mintSupply, 'failed');
  assert.ok(failed.mint);

  chain.clearFailure();
  const { state } = await s.run(chain, {
    state: failed,
    statePath: path.join(s.store.stateDir, fs.readdirSync(s.store.stateDir)[0]),
  });

  assert.equal(state.status, 'complete');
  assert.equal(chain.calls.filter((call) => call === 'createMint').length, 1);
  assert.equal(chain.snapshot().mint.supply, 1000n * 10n ** 6n);
  assert.equal(chain.snapshot().tokenAccount.amount, 1000n * 10n ** 6n);
});

test('deployToken is a no-op when the state is already complete', async (t) => {
  const s = setup(t);
  const chain = createFakeChain();
  const first = await s.run(chain);
  const callsAfterFirstRun = [...chain.calls];

  const second = await s.run(chain, {
    state: first.state,
    statePath: first.path,
  });

  assert.equal(second.state.status, 'complete');
  assert.deepEqual(chain.calls, callsAfterFirstRun);
});

test('deployToken does not mint twice if a resumed state already has the supply', async (t) => {
  const s = setup(t);
  const chain = createFakeChain();
  const first = await s.run(chain);

  first.state.status = 'in_progress';
  first.state.steps.mintSupply = 'running';
  const resumed = await s.run(chain, {
    state: first.state,
    statePath: first.path,
  });

  assert.equal(resumed.state.status, 'complete');
  assert.equal(chain.calls.filter((call) => call === 'mintTo').length, 1);
});

test('deployToken refuses to resume with a different recipient or supply', async (t) => {
  const s = setup(t);
  const chain = createFakeChain();
  const first = await s.run(chain);

  const otherRecipient = Keypair.generate();
  const changed = makeConfig({
    payer: s.payer,
    recipient: otherRecipient,
  });

  await assert.rejects(
    deployToken({
      config: changed,
      chain,
      store: s.store,
      metadataSha256: METADATA_SHA256,
      state: first.state,
      statePath: first.path,
      logger: SILENT,
    }),
    /does not match.*recipient/i,
  );
});

test('verifyState detects a supply mismatch before marking the run complete', async (t) => {
  const s = setup(t);
  const chain = createFakeChain({ mintExtra: 1n });

  await assert.rejects(s.run(chain), /supply/i);

  const failed = s.store.load(
    path.join(s.store.stateDir, fs.readdirSync(s.store.stateDir)[0]),
  );
  assert.equal(failed.status, 'failed');
  assert.equal(failed.steps.verify, 'failed');
});

test('deployToken transfers authorities to the recipient when revocation is disabled', async (t) => {
  const s = setup(t, {
    revokeMintAuthority: false,
    revokeFreezeAuthority: false,
  });
  const chain = createFakeChain();
  const { state } = await s.run(chain);

  assert.equal(state.status, 'complete');
  assert.deepEqual(state.expectedAuthorities, {
    mint: s.recipient.publicKey.toBase58(),
    freeze: s.recipient.publicKey.toBase58(),
  });
  assert.equal(state.signatures.setMintAuthority, 'sig-set-mint-authority');
  assert.equal(state.signatures.setFreezeAuthority, 'sig-set-freeze-authority');
});

test('verifyState is exported for independent verification', async (t) => {
  const s = setup(t);
  const chain = createFakeChain();
  const { state } = await s.run(chain);

  await assert.doesNotReject(verifyState({ config: s.config, chain, state }));

  state.expectedAuthorities.mint = 'wrong-authority';
  await assert.rejects(
    verifyState({ config: s.config, chain, state }),
    /mint authority/i,
  );
});

test('verifyState checks the metadata update authority', async (t) => {
  const s = setup(t);
  const chain = createFakeChain();
  const { state } = await s.run(chain);
  const metadata = chain.snapshot().metadata;
  const corrupted = {
    ...chain,
    async getMetadataAccount() {
      return { ...metadata, updateAuthority: 'wrong-update-authority' };
    },
  };

  await assert.rejects(
    verifyState({ config: s.config, chain: corrupted, state }),
    /metadata update authority/i,
  );
});

test('verifyState checks metadata mutability against the saved intent', async (t) => {
  const s = setup(t, { immutableMetadata: true });
  const chain = createFakeChain();
  const { state } = await s.run(chain);
  assert.equal(state.immutableMetadata, true);
  assert.equal(chain.snapshot().metadata.isMutable, false);

  const metadata = chain.snapshot().metadata;
  const corrupted = {
    ...chain,
    async getMetadataAccount() {
      return { ...metadata, isMutable: true };
    },
  };

  await assert.rejects(
    verifyState({ config: s.config, chain: corrupted, state }),
    /metadata.*mutable|mutab/i,
  );
});

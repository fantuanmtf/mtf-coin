import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Keypair, PublicKey } from '@solana/web3.js';

import { createBankrunChain } from '../../src/deploy/bankrun-chain.js';
import { STEP_NAMES, deployToken, verifyState } from '../../src/deploy/engine.js';
import { createStateStore } from '../../src/state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCAL_DIR = path.join(ROOT, '.local');
const PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');

// solana-bankrun reads this when it loads the program ELF.
process.env.SBF_OUT_DIR = LOCAL_DIR;
process.env.RUST_LOG ||= 'error';

const hasProgram = fs.existsSync(path.join(LOCAL_DIR, 'mpl_token_metadata.so'));

function metadataSha256() {
  return 'b'.repeat(64);
}

test(
  'bankrun chain deploys the real engine from mint to verified metadata',
  { skip: hasProgram ? false : 'run npm run fetch:mpl first' },
  async (t) => {
    const { start } = await import('solana-bankrun');
    const context = await start(
      [{ name: 'mpl_token_metadata', programId: PROGRAM_ID }],
      [],
    );
    const client = context.banksClient;
    const payer = context.payer;
    const recipient = Keypair.generate();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-bankrun-'));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    const config = {
      cluster: 'local',
      rpcUrl: 'http://127.0.0.1:8899',
      payer: payer.publicKey.toBase58(),
      recipient: recipient.publicKey.toBase58(),
      updateAuthority: recipient.publicKey.toBase58(),
      keypair: payer,
      decimals: 6,
      supply: '1000000',
      metadataUri: 'https://example.com/mtf-smoke.json',
      revokeMintAuthority: true,
      revokeFreezeAuthority: true,
      immutableMetadata: false,
      token: {
        name: 'MtF Coin Smoke',
        symbol: 'MTFS',
        image: 'https://example.com/mtf-smoke.png',
      },
    };

    const store = createStateStore({
      stateDir,
      now: () => new Date('2026-12-04T00:00:00.000Z'),
    });
    const chain = createBankrunChain({ client, payer, context });
    const logger = { info() {} };

    const { state, path: statePath } = await deployToken({
      config,
      chain,
      store,
      metadataSha256: metadataSha256(),
      deploymentId: 'bankrun-integration',
      logger,
    });

    assert.equal(state.status, 'complete');
    assert.equal(state.steps.createMint, 'done');
    assert.equal(state.steps.verify, 'done');
    for (const step of STEP_NAMES) {
      assert.equal(state.steps[step], 'done', `${step} should be done`);
    }
    assert.match(state.mint, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    assert.match(state.tokenAccount, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    assert.match(state.metadata, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    assert.equal(state.rpc.url, 'http://127.0.0.1:8899');
    assert.equal(state.rpc.custom, false);

    const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(onDisk.status, 'complete');
    assert.equal(onDisk.token.metadataSha256, metadataSha256());

    assert.deepEqual(await verifyState({ config, chain, state }), true);

    const mint = await chain.getMint({ mint: state.mint });
    assert.equal(mint.decimals, 6);
    assert.equal(mint.supply, 1_000_000n * 10n ** 6n);
    assert.equal(mint.mintAuthority, null);
    assert.equal(mint.freezeAuthority, null);

    const account = await chain.getTokenAccount({
      tokenAccount: state.tokenAccount,
    });
    assert.equal(account.owner, config.recipient);
    assert.equal(account.amount, 1_000_000n * 10n ** 6n);

    const metadata = await chain.getMetadataAccount({ mint: state.mint });
    assert.equal(metadata.name, 'MtF Coin Smoke');
    assert.equal(metadata.symbol, 'MTFS');
    assert.equal(metadata.uri, config.metadataUri);
    assert.equal(metadata.updateAuthority, config.updateAuthority);
    assert.equal(metadata.isMutable, true);

    const raw = fs.readFileSync(statePath, 'utf8');
    assert.equal(raw.includes('secretKey'), false);
    assert.equal(raw.includes(payer.secretKey.toString()), false);
  },
);

test(
  'bankrun verify accepts a deliberate post-deployment inflation',
  { skip: hasProgram ? false : 'run npm run fetch:mpl first' },
  async (t) => {
    const { start } = await import('solana-bankrun');
    const context = await start(
      [{ name: 'mpl_token_metadata', programId: PROGRAM_ID }],
      [],
    );
    const client = context.banksClient;
    const payer = context.payer;
    const recipient = Keypair.generate();
    const extraRecipient = Keypair.generate();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-bankrun-inflation-'));
    t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    const config = {
      cluster: 'local',
      rpcUrl: 'http://127.0.0.1:8899',
      payer: payer.publicKey.toBase58(),
      recipient: recipient.publicKey.toBase58(),
      updateAuthority: recipient.publicKey.toBase58(),
      keypair: payer,
      decimals: 6,
      supply: '1000',
      metadataUri: 'https://example.com/mtf-inflation.json',
      revokeMintAuthority: false,
      revokeFreezeAuthority: true,
      immutableMetadata: false,
      token: {
        name: 'MtF Coin Inflation',
        symbol: 'MTFI',
        image: 'https://example.com/mtf-inflation.png',
      },
    };

    const store = createStateStore({
      stateDir,
      now: () => new Date('2026-12-05T00:00:00.000Z'),
    });
    const chain = createBankrunChain({ client, payer, context });
    const { state } = await deployToken({
      config,
      chain,
      store,
      metadataSha256: metadataSha256(),
      deploymentId: 'bankrun-inflation',
      logger: { info() {} },
    });

    const destination = await chain.getOrCreateTokenAccount({
      mint: state.mint,
      owner: extraRecipient.publicKey.toBase58(),
      payer,
    });
    await chain.mintTo({
      mint: state.mint,
      tokenAccount: destination.tokenAccount,
      authority: recipient,
      amount: 1_000_000n,
    });

    const mint = await chain.getMint({ mint: state.mint });
    assert.equal(mint.supply, 1_001_000_000n);
    assert.equal(mint.mintAuthority, recipient.publicKey.toBase58());
    assert.equal(
      (await chain.getTokenAccount({ tokenAccount: state.tokenAccount })).amount,
      1_000_000_000n,
    );
    assert.equal(
      (await chain.getTokenAccount({ tokenAccount: destination.tokenAccount }))
        .amount,
      1_000_000n,
    );

    await assert.rejects(
      verifyState({ config, chain, state }),
      /mint supply mismatch/i,
    );
    assert.equal(
      await verifyState({ config, chain, state, allowSupplyIncrease: true }),
      true,
    );
    assert.equal(
      await verifyState({
        config,
        chain,
        state,
        expectedSupplyRaw: 1_001_000_000n,
      }),
      true,
    );
    await assert.rejects(
      verifyState({
        config,
        chain,
        state,
        expectedSupplyRaw: 1_002_000_000n,
      }),
      /mint supply mismatch/i,
    );
  },
);

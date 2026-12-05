import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';

import { createBankrunChain } from '../../src/deploy/bankrun-chain.js';
import { mintMore } from '../../src/mint-more.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCAL_DIR = path.join(ROOT, '.local');
const PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const DECIMALS = 6;

process.env.SBF_OUT_DIR = LOCAL_DIR;
process.env.RUST_LOG ||= 'error';

const hasProgram = fs.existsSync(path.join(LOCAL_DIR, 'mpl_token_metadata.so'));

async function sendInstructions({ client, payer, context, instructions, signers = [] }) {
  const transaction = new Transaction();
  const latest = await client.getLatestBlockhash();
  transaction.recentBlockhash = latest ? latest[0] : context.lastBlockhash;
  transaction.feePayer = payer.publicKey;
  transaction.add(...instructions);

  const byPubkey = new Map([
    [payer.publicKey.toBase58(), payer],
    ...signers.map((signer) => [signer.publicKey.toBase58(), signer]),
  ]);
  const required = new Set([payer.publicKey.toBase58()]);
  for (const instruction of instructions) {
    for (const key of instruction.keys) {
      if (key.isSigner) required.add(key.pubkey.toBase58());
    }
  }

  transaction.sign(
    ...[...required]
      .map((address) => byPubkey.get(address))
      .filter((signer) => signer !== undefined),
  );

  const result = await client.tryProcessTransaction(transaction);
  return {
    ok: !result.result,
    error: result.result ?? null,
    logs: result.meta?.logMessages ?? [],
  };
}

test(
  'mint-more mints, enforces authority/decimals/cap, and creates the destination ATA',
  { skip: hasProgram ? false : 'run npm run fetch:mpl first' },
  async (t) => {
    const { start } = await import('solana-bankrun');
    const context = await start(
      [{ name: 'mpl_token_metadata', programId: PROGRAM_ID }],
      [],
    );
    const client = context.banksClient;
    const payer = context.payer;
    const chain = createBankrunChain({ client, payer, context });

    const authority = Keypair.generate();
    const initialRecipient = Keypair.generate();
    const mintKeypair = Keypair.generate();

    const created = await chain.createMint({
      decimals: DECIMALS,
      mintAuthority: authority.publicKey.toBase58(),
      freezeAuthority: null,
      signer: mintKeypair,
    });
    const mint = created.mint;

    const initial = await chain.getOrCreateTokenAccount({
      mint,
      owner: initialRecipient.publicKey.toBase58(),
    });
    await chain.mintTo({
      mint,
      tokenAccount: initial.tokenAccount,
      authority,
      amount: 100_000n * 10n ** BigInt(DECIMALS),
    });

    await t.test('positive mint to a new owner creates the ATA and verifies supply', async () => {
      const recipient = Keypair.generate();
      const destination = getAssociatedTokenAddressSync(
        new PublicKey(mint),
        recipient.publicKey,
      );
      assert.equal(
        await chain.getTokenAccount({ tokenAccount: destination.toBase58() }),
        null,
      );

      const result = await mintMore({
        chain,
        authority,
        mint,
        recipient: recipient.publicKey.toBase58(),
        amount: '250.5',
        expectedDecimals: DECIMALS,
        maxSupply: '100250.5',
        confirm: true,
        logger: { info() {} },
      });

      assert.equal(result.sent, true);
      assert.equal(result.createdAta, true);
      assert.equal(result.supply.before, '100000000000');
      assert.equal(result.supply.after, '100250500000');
      assert.equal(result.destinationBalance.before, '0');
      assert.equal(result.destinationBalance.after, '250500000');

      const onChainMint = await chain.getMint({ mint });
      assert.equal(onChainMint.supply, 100_250_500_000n);
      assert.equal(onChainMint.mintAuthority, authority.publicKey.toBase58());

      const account = await chain.getTokenAccount({
        tokenAccount: destination.toBase58(),
      });
      assert.equal(account.owner, recipient.publicKey.toBase58());
      assert.equal(account.mint, mint);
      assert.equal(account.amount, 250_500_000n);
    });

    await t.test('read-only preflight does not send or create anything', async () => {
      const recipient = Keypair.generate();
      const destination = getAssociatedTokenAddressSync(
        new PublicKey(mint),
        recipient.publicKey,
      );
      const before = await chain.getMint({ mint });

      const result = await mintMore({
        chain,
        authority,
        mint,
        recipient: recipient.publicKey.toBase58(),
        amount: '1',
        expectedDecimals: DECIMALS,
        confirm: false,
        logger: { info() {} },
      });

      assert.equal(result.sent, false);
      assert.equal(result.rawAmount, 1_000_000n);
      assert.equal(
        await chain.getTokenAccount({ tokenAccount: destination.toBase58() }),
        null,
      );
      assert.equal((await chain.getMint({ mint })).supply, before.supply);
    });

    await t.test('an unauthorized on-chain mint fails and leaves supply unchanged', async () => {
      const attacker = Keypair.generate();
      const before = await chain.getMint({ mint });

      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createMintToInstruction(
            new PublicKey(mint),
            new PublicKey(initial.tokenAccount),
            attacker.publicKey,
            1n,
          ),
        ],
        signers: [attacker],
      });

      assert.equal(result.ok, false, JSON.stringify(result));
      assert.ok(result.error);
      assert.equal((await chain.getMint({ mint })).supply, before.supply);
      assert.equal(
        (await chain.getTokenAccount({ tokenAccount: initial.tokenAccount }))
          .amount,
        100_000n * 10n ** BigInt(DECIMALS),
      );
    });

    await t.test('the tool refuses a keypair that is not the mint authority', async () => {
      const attacker = Keypair.generate();
      const recipient = Keypair.generate();
      const before = await chain.getMint({ mint });

      await assert.rejects(
        mintMore({
          chain,
          authority: attacker,
          mint,
          recipient: recipient.publicKey.toBase58(),
          amount: '1',
          expectedDecimals: DECIMALS,
          confirm: true,
          logger: { info() {} },
        }),
        /mint authority mismatch/i,
      );
      assert.equal((await chain.getMint({ mint })).supply, before.supply);
    });

    await t.test('the tool enforces the optional max-supply cap', async () => {
      const recipient = Keypair.generate();
      const before = await chain.getMint({ mint });

      await assert.rejects(
        mintMore({
          chain,
          authority,
          mint,
          recipient: recipient.publicKey.toBase58(),
          amount: '0.000001',
          expectedDecimals: DECIMALS,
          maxSupply: '100250.5',
          confirm: true,
          logger: { info() {} },
        }),
        /max supply/i,
      );
      assert.equal((await chain.getMint({ mint })).supply, before.supply);
    });

    await t.test('the tool accepts an exact cap boundary', async () => {
      const recipient = Keypair.generate();
      const result = await mintMore({
        chain,
        authority,
        mint,
        recipient: recipient.publicKey.toBase58(),
        amount: '0.5',
        expectedDecimals: DECIMALS,
        maxSupply: '100251',
        confirm: true,
        logger: { info() {} },
      });

      assert.equal(result.sent, true);
      assert.equal(result.supply.before, '100250500000');
      assert.equal(result.supply.after, '100251000000');
    });

    await t.test('the tool refuses a decimals mismatch', async () => {
      const recipient = Keypair.generate();
      const before = await chain.getMint({ mint });

      await assert.rejects(
        mintMore({
          chain,
          authority,
          mint,
          recipient: recipient.publicKey.toBase58(),
          amount: '1',
          expectedDecimals: 9,
          confirm: true,
          logger: { info() {} },
        }),
        /decimals mismatch/i,
      );
      assert.equal((await chain.getMint({ mint })).supply, before.supply);
    });

    await t.test('the tool refuses a revoked mint authority', async () => {
      const revokedMintKeypair = Keypair.generate();
      const revoked = await chain.createMint({
        decimals: DECIMALS,
        mintAuthority: payer.publicKey.toBase58(),
        freezeAuthority: null,
        signer: revokedMintKeypair,
      });
      await chain.setMintAuthority({
        mint: revoked.mint,
        currentAuthority: payer.publicKey.toBase58(),
        newAuthority: null,
      });

      await assert.rejects(
        mintMore({
          chain,
          authority: payer,
          mint: revoked.mint,
          recipient: Keypair.generate().publicKey.toBase58(),
          amount: '1',
          expectedDecimals: DECIMALS,
          confirm: true,
          logger: { info() {} },
        }),
        /revoked/i,
      );
    });
  },
);

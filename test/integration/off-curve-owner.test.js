import assert from 'node:assert/strict';
import test from 'node:test';

import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { Keypair, PublicKey } from '@solana/web3.js';

import { createBankrunChain } from '../../src/deploy/bankrun-chain.js';
import { deriveAssociatedTokenAddress } from '../../src/token-accounts.js';

const SQUADS_PROGRAM_ID = new PublicKey(
  'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
);
const DECIMALS = 6;

test('bankrun creates and mints to an ATA owned by an off-curve PDA', async () => {
  const { start } = await import('solana-bankrun');
  const context = await start([], []);
  const client = context.banksClient;
  const payer = context.payer;
  const chain = createBankrunChain({ client, payer, context, logger: { info() {} } });

  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from('mtf-off-curve-vault')],
    SQUADS_PROGRAM_ID,
  );
  assert.equal(PublicKey.isOnCurve(vault.toBytes()), false);

  const mintKeypair = Keypair.generate();
  const { mint } = await chain.createMint({
    decimals: DECIMALS,
    mintAuthority: payer.publicKey.toBase58(),
    freezeAuthority: null,
    signer: mintKeypair,
  });

  assert.throws(() => getAssociatedTokenAddressSync(new PublicKey(mint), vault));

  const expected = deriveAssociatedTokenAddress({
    mint,
    owner: vault.toBase58(),
  });
  const account = await chain.getOrCreateTokenAccount({
    mint,
    owner: vault.toBase58(),
    payer,
  });

  assert.equal(account.created, true);
  assert.equal(account.tokenAccount, expected.toBase58());
  assert.equal(
    (await chain.getTokenAccount({ tokenAccount: account.tokenAccount })).owner,
    vault.toBase58(),
  );

  await chain.mintTo({
    mint,
    tokenAccount: account.tokenAccount,
    authority: payer,
    amount: 123_000_000n,
  });

  const funded = await chain.getTokenAccount({
    tokenAccount: account.tokenAccount,
  });
  assert.equal(funded.amount, 123_000_000n);
  assert.equal(funded.owner, vault.toBase58());
  assert.equal((await chain.getMint({ mint })).supply, 123_000_000n);
});

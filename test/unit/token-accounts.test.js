import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { Keypair, PublicKey } from '@solana/web3.js';

import { deriveAssociatedTokenAddress } from '../../src/token-accounts.js';

const SQUADS_PROGRAM_ID = new PublicKey(
  'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
);

function offCurveOwner() {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from('mtf-test-vault')],
    SQUADS_PROGRAM_ID,
  );
  assert.equal(PublicKey.isOnCurve(pda.toBytes()), false);
  return pda;
}

test('derives an associated token address for an off-curve PDA owner', () => {
  const mint = Keypair.generate().publicKey;
  const owner = offCurveOwner();

  const derived = deriveAssociatedTokenAddress({
    mint: mint.toBase58(),
    owner: owner.toBase58(),
  });

  assert.ok(derived instanceof PublicKey);
  assert.equal(
    derived.toBase58(),
    getAssociatedTokenAddressSync(mint, owner, true).toBase58(),
  );
});

test('derives the same address for on-curve owners as the default helper', () => {
  const mint = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;

  assert.equal(
    deriveAssociatedTokenAddress({
      mint: mint.toBase58(),
      owner: owner.toBase58(),
    }).toBase58(),
    getAssociatedTokenAddressSync(mint, owner).toBase58(),
  );
});

test('the default helper still rejects an off-curve owner', () => {
  const mint = Keypair.generate().publicKey;
  const owner = offCurveOwner();

  assert.throws(() => getAssociatedTokenAddressSync(mint, owner));
  assert.doesNotThrow(() =>
    deriveAssociatedTokenAddress({
      mint: mint.toBase58(),
      owner: owner.toBase58(),
    }),
  );
});

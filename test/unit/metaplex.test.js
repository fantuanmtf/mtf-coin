import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, TransactionInstruction } from '@solana/web3.js';

import {
  METAPLEX_PROGRAM_ID,
  buildMetadataInstructions,
  toWeb3Instruction,
} from '../../src/metaplex.js';

const TOKEN = Object.freeze({
  name: 'MtF Coin',
  symbol: 'MTF',
  metadataUri: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/metadata/token.json',
});

test('toWeb3Instruction converts a Umi instruction without changing its data', () => {
  const payer = Keypair.generate();
  const umiInstruction = {
    programId: METAPLEX_PROGRAM_ID,
    keys: [
      { pubkey: payer.publicKey.toBase58(), isSigner: true, isWritable: true },
    ],
    data: new Uint8Array([1, 2, 3, 4]),
  };

  const instruction = toWeb3Instruction(umiInstruction);

  assert.ok(instruction instanceof TransactionInstruction);
  assert.equal(instruction.programId.toBase58(), METAPLEX_PROGRAM_ID);
  assert.equal(instruction.keys.length, 1);
  assert.equal(instruction.keys[0].pubkey.toBase58(), payer.publicKey.toBase58());
  assert.equal(instruction.keys[0].isSigner, true);
  assert.deepEqual(Array.from(instruction.data), [1, 2, 3, 4]);
});

test('toWeb3Instruction rejects malformed Umi instructions', () => {
  assert.throws(() => toWeb3Instruction(null), /instruction/i);
  assert.throws(
    () => toWeb3Instruction({ programId: 'not-a-key', keys: [], data: [] }),
    /program|public key/i,
  );
});

test('buildMetadataInstructions builds a signed Metaplex metadata instruction', () => {
  const payer = Keypair.generate();
  const mint = Keypair.generate();
  const updateAuthority = Keypair.generate();

  const { instructions, metadataPda } = buildMetadataInstructions({
    rpcUrl: 'http://127.0.0.1:8899',
    payer,
    mint: mint.publicKey.toBase58(),
    updateAuthority: updateAuthority.publicKey.toBase58(),
    token: TOKEN,
    isMutable: false,
  });

  assert.ok(Array.isArray(instructions));
  assert.ok(instructions.length >= 1);
  assert.ok(instructions.every((ix) => ix instanceof TransactionInstruction));
  assert.equal(instructions[0].programId.toBase58(), METAPLEX_PROGRAM_ID);
  assert.match(metadataPda, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

  const data = Buffer.concat(instructions.map((ix) => ix.data));
  assert.ok(data.includes(Buffer.from(TOKEN.name)));
  assert.ok(data.includes(Buffer.from(TOKEN.symbol)));
  assert.ok(data.includes(Buffer.from(TOKEN.metadataUri)));

  const keys = instructions.flatMap((ix) => ix.keys.map((key) => key.pubkey.toBase58()));
  assert.ok(keys.includes(payer.publicKey.toBase58()));
  assert.ok(keys.includes(mint.publicKey.toBase58()));
  assert.ok(keys.includes(updateAuthority.publicKey.toBase58()));
});

test('buildMetadataInstructions defaults mint authority to the payer', () => {
  const payer = Keypair.generate();
  const mint = Keypair.generate();

  const { instructions } = buildMetadataInstructions({
    rpcUrl: 'http://127.0.0.1:8899',
    payer,
    mint: mint.publicKey.toBase58(),
    updateAuthority: payer.publicKey.toBase58(),
    token: TOKEN,
  });

  const signerKeys = instructions.flatMap((ix) =>
    ix.keys.filter((key) => key.isSigner).map((key) => key.pubkey.toBase58()),
  );
  assert.ok(signerKeys.includes(payer.publicKey.toBase58()));
});

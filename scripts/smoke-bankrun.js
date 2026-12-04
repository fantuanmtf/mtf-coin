#!/usr/bin/env node
/**
 * Local smoke test using solana-bankrun (an in-process Solana 1.18 runtime).
 *
 * This is the no-validator fallback: it creates a real SPL mint, token account,
 * initial supply and Metaplex metadata, then verifies the resulting accounts.
 * It does not need a network, a faucet or a downloaded solana-test-validator.
 *
 * Proof is written to logs/smoke-bankrun-<stamp>.log (and -latest.log).
 * No secret keys are written anywhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AuthorityType,
  MINT_SIZE,
  MintLayout,
  AccountLayout,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createInitializeMintInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { base58, keypairIdentity } from '@metaplex-foundation/umi';
import {
  createMetadataAccountV3,
  findMetadataPda,
  getMetadataAccountDataSerializer,
  mplTokenMetadata,
} from '@metaplex-foundation/mpl-token-metadata';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOCAL_DIR = path.join(ROOT, '.local');
const LOG_DIR = path.join(ROOT, 'logs');
const METAPLEX_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const TOKEN_NAME = 'MtF Coin Smoke';
const TOKEN_SYMBOL = 'MTFS';
const TOKEN_DECIMALS = 6;
const TOKEN_SUPPLY = 1_000_000n;
const METADATA_URI = 'https://example.com/mtf-smoke.json';

// Keep the native runtime quiet unless the caller asks for more.
process.env.RUST_LOG ||= 'error';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const logLines = [];

function log(line = '') {
  console.log(line);
  logLines.push(line);
}

function recordLogs(label, messages) {
  if (!messages || messages.length === 0) return;
  log(`  ${label} logs:`);
  for (const message of messages) log(`    ${message}`);
}

function toWeb3Instruction(ix) {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programId.toString()),
    keys: ix.keys.map((key) => ({
      pubkey: new PublicKey(key.pubkey.toString()),
      isSigner: key.isSigner,
      isWritable: key.isWritable,
    })),
    data: Buffer.from(ix.data),
  });
}

function writeArtifacts(summary, status) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `smoke-bankrun-${stamp}.log`);
  const latestPath = path.join(LOG_DIR, 'smoke-bankrun-latest.log');
  const jsonPath = path.join(LOG_DIR, `smoke-bankrun-${stamp}.json`);
  logLines.push('', `Result: ${status}`);
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`);
  fs.copyFileSync(logPath, latestPath);
  fs.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`\nLog:  ${logPath}`);
  console.log(`Copy: ${latestPath}`);
  console.log(`JSON: ${jsonPath}`);
}

async function main() {
  if (!fs.existsSync(path.join(LOCAL_DIR, 'mpl_token_metadata.so'))) {
    throw new Error(
      `Missing ${path.join(LOCAL_DIR, 'mpl_token_metadata.so')}. Run npm run fetch:mpl first.`,
    );
  }

  // bankrun searches this directory for <program-name>.so
  process.env.SBF_OUT_DIR = LOCAL_DIR;
  const { start } = await import('solana-bankrun');

  log('MtF Coin / Solana local smoke test (bankrun)');
  log('==================================================');
  log(`Timestamp:        ${new Date().toISOString()}`);
  log('Runtime:          solana-bankrun 0.4.0 (in-process Solana 1.18)');
  log('Cluster:          local-bankrun (no network)');
  log(`Metaplex program: ${METAPLEX_PROGRAM_ID.toBase58()}`);
  log(`Token:            ${TOKEN_NAME} (${TOKEN_SYMBOL})`);
  log(`Decimals:         ${TOKEN_DECIMALS}`);
  log(`Supply:           ${TOKEN_SUPPLY.toLocaleString('en-US')}`);
  log(`Metadata URI:     ${METADATA_URI}`);
  log('');

  const context = await start(
    [{ name: 'mpl_token_metadata', programId: METAPLEX_PROGRAM_ID }],
    [],
  );
  const client = context.banksClient;
  const payer = context.payer;
  const recipient = Keypair.generate();
  const mintKeypair = Keypair.generate();
  const mint = mintKeypair.publicKey;
  const ata = getAssociatedTokenAddressSync(mint, recipient.publicKey);
  const rawSupply = TOKEN_SUPPLY * 10n ** BigInt(TOKEN_DECIMALS);

  log(`Payer:            ${payer.publicKey.toBase58()}`);
  log(`Recipient:        ${recipient.publicKey.toBase58()}`);
  log(`Mint:             ${mint.toBase58()}`);
  log(`Token account:    ${ata.toBase58()}`);
  log(`Raw supply:       ${rawSupply.toString()}`);
  log('');

  const signatures = {};

  async function send(label, instructions, extraSigners = []) {
    const tx = new Transaction();
    const latest = await client.getLatestBlockhash();
    tx.recentBlockhash = latest ? latest[0] : context.lastBlockhash;
    tx.feePayer = payer.publicKey;
    tx.add(...instructions);

    const required = new Set([payer.publicKey.toBase58()]);
    for (const ix of instructions) {
      for (const key of ix.keys) {
        if (key.isSigner) required.add(key.pubkey.toBase58());
      }
    }
    const byPubkey = new Map();
    for (const keypair of [payer, ...extraSigners]) {
      byPubkey.set(keypair.publicKey.toBase58(), keypair);
    }
    const signers = [...required]
      .map((pubkey) => byPubkey.get(pubkey))
      .filter((keypair) => keypair !== undefined);
    tx.sign(...signers);

    const signature = base58.deserialize(new Uint8Array(tx.signatures[0].signature))[0];
    const result = await client.tryProcessTransaction(tx);
    if (result.result) {
      throw new Error(
        `${label} failed: ${result.result}\n${(result.meta?.logMessages ?? []).join('\n')}`,
      );
    }
    signatures[label] = signature;
    log(`  signature: ${signature}`);
    recordLogs(label, result.meta?.logMessages);
    return signature;
  }

  log('[1/6] Create mint account and initialize mint');
  const rent = await client.getRent();
  const mintRent = rent.minimumBalance(BigInt(MINT_SIZE));
  await send(
    'createMint',
    [
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: mint,
        lamports: Number(mintRent),
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMintInstruction(
        mint,
        TOKEN_DECIMALS,
        payer.publicKey,
        payer.publicKey,
      ),
    ],
    [mintKeypair],
  );
  log('');

  log('[2/6] Create associated token account for recipient');
  await send('createAta', [
    createAssociatedTokenAccountInstruction(
      payer.publicKey,
      ata,
      recipient.publicKey,
      mint,
    ),
  ]);
  log('');

  log('[3/6] Mint initial supply to recipient');
  await send('mintTo', [
    createMintToInstruction(mint, ata, payer.publicKey, rawSupply),
  ]);
  log('');

  log('[4/6] Create Metaplex metadata');
  const umi = createUmi('http://127.0.0.1:8899').use(mplTokenMetadata());
  umi.use(keypairIdentity(umi.eddsa.createKeypairFromSecretKey(payer.secretKey)));
  const metadataPda = findMetadataPda(umi, { mint: mint.toBase58() })[0];
  const metadataBuilder = createMetadataAccountV3(umi, {
    mint: mint.toBase58(),
    mintAuthority: umi.identity,
    payer: umi.identity,
    updateAuthority: recipient.publicKey.toBase58(),
    data: {
      name: TOKEN_NAME,
      symbol: TOKEN_SYMBOL,
      uri: METADATA_URI,
      sellerFeeBasisPoints: 0,
      creators: null,
      collection: null,
      uses: null,
    },
    isMutable: true,
    collectionDetails: null,
  });
  const metadataInstructions = metadataBuilder.getInstructions().map(toWeb3Instruction);
  await send('createMetadata', metadataInstructions);
  log(`  metadata PDA: ${metadataPda.toString()}`);
  log('');

  log('[5/6] Transfer mint authority to recipient');
  await send('transferMintAuthority', [
    createSetAuthorityInstruction(
      mint,
      payer.publicKey,
      AuthorityType.MintTokens,
      recipient.publicKey,
    ),
  ]);
  log('');

  log('[6/6] Revoke freeze authority');
  await send('revokeFreezeAuthority', [
    createSetAuthorityInstruction(
      mint,
      payer.publicKey,
      AuthorityType.FreezeAccount,
      null,
    ),
  ]);
  log('');

  log('Verification');
  log('------------');
  const mintAccount = await client.getAccount(mint);
  if (!mintAccount) throw new Error('Mint account not found');
  const mintData = MintLayout.decode(mintAccount.data);
  const mintAuthority = mintData.mintAuthorityOption ? mintData.mintAuthority : null;
  const freezeAuthority = mintData.freezeAuthorityOption ? mintData.freezeAuthority : null;
  log(`Mint owner:        ${mintAccount.owner.toBase58()}`);
  log(`Mint decimals:     ${mintData.decimals}`);
  log(`Mint supply:       ${mintData.supply.toString()}`);
  log(`Mint authority:    ${mintAuthority?.toBase58() ?? 'none'}`);
  log(`Freeze authority:  ${freezeAuthority?.toBase58() ?? 'none'}`);

  const ataAccount = await client.getAccount(ata);
  if (!ataAccount) throw new Error('Token account not found');
  const ataData = AccountLayout.decode(ataAccount.data);
  log(`Token account:     ${ataAccount.owner.toBase58()}`);
  log(`Token amount:      ${ataData.amount.toString()}`);
  log(`Token mint:        ${ataData.mint.toBase58()}`);
  log(`Token owner:       ${ataData.owner.toBase58()}`);

  const metadataAccount = await client.getAccount(new PublicKey(metadataPda.toString()));
  if (!metadataAccount) throw new Error('Metadata account not found');
  const [metadata] = getMetadataAccountDataSerializer().deserialize(metadataAccount.data);
  log(`Metadata owner:    ${metadataAccount.owner.toBase58()}`);
  log(`Metadata name:     ${metadata.name}`);
  log(`Metadata symbol:   ${metadata.symbol}`);
  log(`Metadata URI:      ${metadata.uri}`);
  log(`Metadata update:   ${metadata.updateAuthority.toString()}`);
  log('');

  log('Transaction status');
  log('------------------');
  for (const [label, signature] of Object.entries(signatures)) {
    const status = await client.getTransactionStatus(signature);
    if (!status) throw new Error(`Transaction not found: ${label} ${signature}`);
    log(`${label}: ${signature} -> ${status.err ?? 'ok'}`);
  }
  log('');

  if (mintData.decimals !== TOKEN_DECIMALS) throw new Error('Decimals mismatch');
  if (mintData.supply !== rawSupply) throw new Error('Supply mismatch');
  if (ataData.amount !== rawSupply) throw new Error('Token account amount mismatch');
  if (mintAuthority?.toBase58() !== recipient.publicKey.toBase58()) {
    throw new Error('Mint authority was not transferred to recipient');
  }
  if (freezeAuthority !== null) throw new Error('Freeze authority was not revoked');
  if (metadata.name !== TOKEN_NAME) throw new Error('Metadata name mismatch');
  if (metadata.symbol !== TOKEN_SYMBOL) throw new Error('Metadata symbol mismatch');
  if (metadata.uri !== METADATA_URI) throw new Error('Metadata URI mismatch');
  if (ataAccount.owner.toBase58() !== TOKEN_PROGRAM_ID.toBase58()) {
    throw new Error('Token account owner is not the SPL Token program');
  }
  if (metadataAccount.owner.toBase58() !== METAPLEX_PROGRAM_ID.toBase58()) {
    throw new Error('Metadata account owner is not the Metaplex program');
  }

  log('All checks passed.');
  return {
    status: 'SMOKE_TEST_OK',
    timestamp: new Date().toISOString(),
    runtime: 'solana-bankrun 0.4.0',
    cluster: 'local-bankrun',
    metaplexProgram: METAPLEX_PROGRAM_ID.toBase58(),
    payer: payer.publicKey.toBase58(),
    recipient: recipient.publicKey.toBase58(),
    mint: mint.toBase58(),
    tokenAccount: ata.toBase58(),
    metadata: metadataPda.toString(),
    token: {
      name: TOKEN_NAME,
      symbol: TOKEN_SYMBOL,
      decimals: TOKEN_DECIMALS,
      supply: TOKEN_SUPPLY.toString(),
      rawSupply: rawSupply.toString(),
      metadataUri: METADATA_URI,
    },
    signatures,
    checks: {
      mintExists: true,
      tokenAccountExists: true,
      metadataExists: true,
      supplyMatches: true,
      mintAuthorityTransferred: true,
      freezeAuthorityRevoked: true,
      metadataDecoded: true,
    },
  };
}

try {
  const summary = await main();
  writeArtifacts(summary, 'SMOKE_TEST_OK');
} catch (error) {
  log('');
  log(`SMOKE_TEST_FAILED: ${error instanceof Error ? error.stack : String(error)}`);
  writeArtifacts(
    { status: 'SMOKE_TEST_FAILED', timestamp: new Date().toISOString() },
    'SMOKE_TEST_FAILED',
  );
  process.exitCode = 1;
}

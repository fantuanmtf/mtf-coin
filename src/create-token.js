import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import {
  AuthorityType,
  createMint,
  getAccount,
  getMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  setAuthority,
} from '@solana/spl-token';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { keypairIdentity } from '@metaplex-foundation/umi';
import {
  createMetadataAccountV3,
  findMetadataPda,
  mplTokenMetadata,
} from '@metaplex-foundation/mpl-token-metadata';
import { loadConfig, printHelp } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEPLOYMENT_FILE = path.join(ROOT, 'deployment.json');
const MIN_BALANCE_LAMPORTS = 0.02 * LAMPORTS_PER_SOL;

function section(step, message) {
  console.log(`\n[${step}] ${message}`);
}

function writeState(state) {
  fs.writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  console.log(`State written to ${DEPLOYMENT_FILE}`);
}

async function ensureBalance(connection, payer, { airdrop, cluster }) {
  const balance = await connection.getBalance(payer.publicKey);
  console.log(`Payer:   ${payer.publicKey.toBase58()}`);
  console.log(`Balance: ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL`);

  if (balance >= MIN_BALANCE_LAMPORTS) return;

  if (cluster === 'devnet' && airdrop) {
    section('airdrop', 'Requesting 2 SOL from the devnet faucet...');
    const signature = await connection.requestAirdrop(payer.publicKey, 2 * LAMPORTS_PER_SOL);
    const latest = await connection.getLatestBlockhash();
    await connection.confirmTransaction({ signature, ...latest }, 'confirmed');
    console.log(`Airdrop confirmed: ${signature}`);
    return;
  }

  const hint =
    cluster === 'devnet'
      ? 'Re-run with --airdrop or fund the wallet.'
      : 'Fund the wallet before running.';
  throw new Error(
    `Payer needs at least 0.02 SOL. Current balance: ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL. ${hint}`,
  );
}

async function main() {
  const config = loadConfig();
  if (config.help) {
    printHelp();
    return;
  }

  const {
    args,
    cluster,
    rpcUrl,
    isMainnet,
    keypairPath,
    keypair,
    payer,
    recipient,
    name,
    symbol,
    decimals,
    supply,
    metadataUri,
    revokeMintAuthority,
    revokeFreezeAuthority,
    immutableMetadata,
  } = config;

  console.log('MtF Coin deployment plan');
  console.log('=======================');
  console.log(`Cluster:          ${cluster}${isMainnet ? ' (MAINNET)' : ''}`);
  console.log(`RPC:              ${rpcUrl}`);
  console.log(`Payer:            ${payer}`);
  console.log(`Keypair:          ${fs.existsSync(keypairPath) ? keypairPath : 'random dry-run keypair'}`);
  console.log(`Recipient:        ${recipient}`);
  console.log(`Token:            ${name} (${symbol})`);
  console.log(`Decimals:         ${decimals}`);
  console.log(`Supply:           ${supply.toLocaleString('en-US')}`);
  console.log(`Metadata URI:     ${metadataUri ?? '(not set)'}`);
  console.log(`Mint authority:   ${revokeMintAuthority ? 'revoke' : `transfer to ${recipient}`}`);
  console.log(`Freeze authority: ${revokeFreezeAuthority ? 'revoke' : `transfer to ${recipient}`}`);
  console.log(`Metadata:         ${immutableMetadata ? 'immutable' : 'mutable (recipient controls updates)'}`);

  if (args.dryRun || !args.confirm) {
    console.log('\nDry run only. No transactions were sent.');
    console.log('Re-run with --confirm to deploy.');
    return;
  }

  if (isMainnet) {
    console.log('\n*** MAINNET RUN: this spends real SOL. ***');
  }

  const connection = new Connection(rpcUrl, 'confirmed');
  await ensureBalance(connection, keypair, { airdrop: args.airdrop, cluster });

  const state = {
    cluster,
    rpcUrl,
    createdAt: new Date().toISOString(),
    payer,
    recipient,
    token: { name, symbol, decimals, supply, metadataUri },
    mint: null,
    tokenAccount: null,
    metadata: null,
    signatures: {},
  };

  section('1/5', 'Creating mint...');
  const mintKeypair = Keypair.generate();
  const mint = await createMint(
    connection,
    keypair,
    keypair.publicKey,
    keypair.publicKey,
    decimals,
    mintKeypair,
  );
  state.mint = mint.toBase58();
  writeState(state);

  section('2/5', 'Creating associated token account...');
  const ata = await getOrCreateAssociatedTokenAccount(
    connection,
    keypair,
    mint,
    new PublicKey(recipient),
  );
  state.tokenAccount = ata.address.toBase58();
  writeState(state);

  section('3/5', 'Minting initial supply...');
  const rawSupply = BigInt(supply) * 10n ** BigInt(decimals);
  const mintSignature = await mintTo(connection, keypair, mint, ata.address, keypair, rawSupply);
  state.signatures.mintTo = mintSignature;
  writeState(state);
  console.log(`Minted ${supply.toLocaleString('en-US')} ${symbol} to ${recipient}`);
  console.log(`Signature: ${mintSignature}`);

  section('4/5', 'Creating Metaplex metadata...');
  const umi = createUmi(rpcUrl).use(mplTokenMetadata());
  const umiKeypair = umi.eddsa.createKeypairFromSecretKey(keypair.secretKey);
  umi.use(keypairIdentity(umiKeypair));

  const metadataBuilder = createMetadataAccountV3(umi, {
    mint: mint.toBase58(),
    mintAuthority: umi.identity,
    payer: umi.identity,
    updateAuthority: recipient,
    data: {
      name,
      symbol,
      uri: metadataUri,
      sellerFeeBasisPoints: 0,
      creators: null,
      collection: null,
      uses: null,
    },
    isMutable: !immutableMetadata,
    collectionDetails: null,
  });
  const metadataIx = metadataBuilder.items[0].instruction;
  const metadataTx = new Transaction().add(
    new TransactionInstruction({
      programId: new PublicKey(metadataIx.programId.toString()),
      keys: metadataIx.keys.map((key) => ({
        pubkey: new PublicKey(key.pubkey.toString()),
        isSigner: key.isSigner,
        isWritable: key.isWritable,
      })),
      data: Buffer.from(metadataIx.data),
    }),
  );
  metadataTx.feePayer = keypair.publicKey;
  const { blockhash: metadataBlockhash } = await connection.getLatestBlockhash('confirmed');
  metadataTx.recentBlockhash = metadataBlockhash;
  metadataTx.sign(keypair);
  const metadataSignature = await connection.sendRawTransaction(metadataTx.serialize(), {
    skipPreflight: false,
  });
  await connection.confirmTransaction(metadataSignature, 'confirmed');
  state.metadata = findMetadataPda(umi, { mint: mint.toBase58() })[0];
  state.signatures.metadata = metadataSignature;
  writeState(state);
  console.log(`Metadata: ${state.metadata}`);
  console.log(`Signature: ${state.signatures.metadata}`);

  section('5/5', 'Finalizing authorities...');
  if (revokeMintAuthority) {
    state.signatures.revokeMintAuthority = await setAuthority(
      connection,
      keypair,
      mint,
      keypair,
      AuthorityType.MintTokens,
      null,
    );
  } else {
    state.signatures.transferMintAuthority = await setAuthority(
      connection,
      keypair,
      mint,
      keypair,
      AuthorityType.MintTokens,
      new PublicKey(recipient),
    );
  }

  if (revokeFreezeAuthority) {
    state.signatures.revokeFreezeAuthority = await setAuthority(
      connection,
      keypair,
      mint,
      keypair,
      AuthorityType.FreezeAccount,
      null,
    );
  } else {
    state.signatures.transferFreezeAuthority = await setAuthority(
      connection,
      keypair,
      mint,
      keypair,
      AuthorityType.FreezeAccount,
      new PublicKey(recipient),
    );
  }
  writeState(state);

  const mintInfo = await getMint(connection, mint);
  const accountInfo = await getAccount(connection, ata.address);

  console.log('\nDone.');
  console.log(`Mint:             ${state.mint}`);
  console.log(`Token account:    ${state.tokenAccount}`);
  console.log(`Supply (raw):     ${accountInfo.amount}`);
  console.log(`Mint authority:   ${mintInfo.mintAuthority?.toBase58() ?? 'none'}`);
  console.log(`Freeze authority: ${mintInfo.freezeAuthority?.toBase58() ?? 'none'}`);
  console.log(`Handoff file:     ${DEPLOYMENT_FILE}`);
  console.log('\nOut of scope: no liquidity, no market, no website, no fiat on-ramp, no promotion.');
}

main().catch((error) => {
  console.error(`\nERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

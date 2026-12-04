import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, PublicKey } from '@solana/web3.js';
import { getAccount, getMint } from '@solana/spl-token';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const METAPLEX_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const deploymentPath = process.argv[2] || path.join(ROOT, 'deployment.json');

if (!fs.existsSync(deploymentPath)) {
  console.error(`Deployment file not found: ${deploymentPath}`);
  process.exit(1);
}

const state = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));
const rpcUrl = process.env.RPC_URL || state.rpcUrl;
if (!rpcUrl) {
  console.error('No RPC URL in deployment file or RPC_URL env.');
  process.exit(1);
}

const connection = new Connection(rpcUrl, 'confirmed');
const mint = new PublicKey(state.mint);
const tokenAccount = new PublicKey(state.tokenAccount);

const mintInfo = await getMint(connection, mint);
const accountInfo = await getAccount(connection, tokenAccount);

const [derivedMetadataPda] = PublicKey.findProgramAddressSync(
  [Buffer.from('metadata'), METAPLEX_PROGRAM_ID.toBuffer(), mint.toBuffer()],
  METAPLEX_PROGRAM_ID,
);
const metadataPda = state.metadata ? new PublicKey(state.metadata.toString()) : derivedMetadataPda;
const metadataInfo = await connection.getAccountInfo(metadataPda);

const signatures = [];
for (const [label, signature] of Object.entries(state.signatures ?? {})) {
  if (!signature) continue;
  const tx = await connection.getTransaction(signature, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0,
  });
  signatures.push({
    label,
    signature,
    found: Boolean(tx),
    slot: tx?.slot ?? null,
    err: tx?.meta?.err ?? null,
    logLines: tx?.meta?.logMessages?.length ?? 0,
    logs: (tx?.meta?.logMessages ?? []).slice(0, 6),
  });
}

const summary = {
  rpcUrl,
  mint: mint.toBase58(),
  decimals: mintInfo.decimals,
  supplyRaw: mintInfo.supply.toString(),
  supplyUi: Number(mintInfo.supply) / 10 ** mintInfo.decimals,
  mintAuthority: mintInfo.mintAuthority?.toBase58() ?? null,
  freezeAuthority: mintInfo.freezeAuthority?.toBase58() ?? null,
  tokenAccount: tokenAccount.toBase58(),
  tokenAmountRaw: accountInfo.amount.toString(),
  tokenAmountUi: Number(accountInfo.amount) / 10 ** mintInfo.decimals,
  metadataPda: metadataPda.toBase58(),
  metadataPdaMatches: metadataPda.equals(derivedMetadataPda),
  metadataOwner: metadataInfo?.owner.toBase58() ?? null,
  metadataBytes: metadataInfo?.data.length ?? 0,
  transactions: signatures,
};

console.log('\n=== on-chain verification ===');
console.log(JSON.stringify(summary, null, 2));
console.log('=== end verification ===\n');

if (!metadataInfo) {
  console.error('Metadata account is missing.');
  process.exit(1);
}
if (signatures.some((tx) => !tx.found || tx.err)) {
  console.error('At least one recorded transaction is missing or failed.');
  process.exit(1);
}

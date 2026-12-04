#!/usr/bin/env node
/**
 * In-process end-to-end smoke test.
 *
 * Unlike the old smoke test, this runs the same deployment engine and metadata
 * instruction builder as the CLI. It is the fastest proof that the production
 * orchestration still works after a refactor.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Keypair, PublicKey } from '@solana/web3.js';

import { createBankrunChain } from '../src/deploy/bankrun-chain.js';
import { STEP_NAMES, deployToken, verifyState } from '../src/deploy/engine.js';
import { buildMetadataDocument, metadataHash } from '../src/metadata.js';
import { createStateStore } from '../src/state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_DIR = path.join(ROOT, '.local');
const LOG_DIR = path.join(ROOT, 'logs');
const STATE_DIR = path.join(LOCAL_DIR, 'smoke-state');
const PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const TOKEN_NAME = 'MtF Coin Smoke';
const TOKEN_SYMBOL = 'MTFS';
const TOKEN_DECIMALS = 6;
const TOKEN_SUPPLY = 1_000_000n;
const METADATA_URI = 'https://example.com/mtf-smoke.json';
const IMAGE_URI = 'https://example.com/mtf-smoke.png';

process.env.SBF_OUT_DIR = LOCAL_DIR;
process.env.RUST_LOG ||= 'error';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const logLines = [];

function log(line = '') {
  console.log(line);
  logLines.push(line);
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
  const programPath = path.join(LOCAL_DIR, 'mpl_token_metadata.so');
  if (!fs.existsSync(programPath)) {
    throw new Error(`Missing ${programPath}. Run npm run fetch:mpl first.`);
  }

  const { start } = await import('solana-bankrun');
  const context = await start(
    [{ name: 'mpl_token_metadata', programId: PROGRAM_ID }],
    [],
  );
  const client = context.banksClient;
  const payer = context.payer;
  const recipient = Keypair.generate();

  const token = {
    name: TOKEN_NAME,
    symbol: TOKEN_SYMBOL,
    description: 'Local bankrun smoke token. No value.',
    image: IMAGE_URI,
    imageType: 'image/png',
    externalUrl: '',
    decimals: TOKEN_DECIMALS,
    supply: TOKEN_SUPPLY.toString(),
  };
  const metadataSha256 = metadataHash(buildMetadataDocument(token));

  const config = {
    cluster: 'local',
    rpcUrl: 'http://127.0.0.1:8899',
    payer: payer.publicKey.toBase58(),
    recipient: recipient.publicKey.toBase58(),
    updateAuthority: recipient.publicKey.toBase58(),
    keypair: payer,
    decimals: TOKEN_DECIMALS,
    supply: TOKEN_SUPPLY.toString(),
    metadataUri: METADATA_URI,
    revokeMintAuthority: true,
    revokeFreezeAuthority: true,
    immutableMetadata: false,
    token: {
      ...token,
      metadataUri: METADATA_URI,
    },
  };

  log('MtF Coin / Solana local smoke test (bankrun)');
  log('==================================================');
  log(`Timestamp:        ${new Date().toISOString()}`);
  log('Runtime:          solana-bankrun 0.4.0 (in-process Solana 1.18)');
  log('Cluster:          local-bankrun (no network)');
  log(`Metaplex program: ${PROGRAM_ID.toBase58()}`);
  log(`Token:            ${TOKEN_NAME} (${TOKEN_SYMBOL})`);
  log(`Decimals:         ${TOKEN_DECIMALS}`);
  log(`Supply:           ${TOKEN_SUPPLY.toLocaleString('en-US')}`);
  log(`Metadata SHA-256: ${metadataSha256}`);
  log(`Payer:            ${config.payer}`);
  log(`Recipient:        ${config.recipient}`);
  log('');

  const store = createStateStore({ stateDir: STATE_DIR });
  const chain = createBankrunChain({
    client,
    payer,
    context,
    logger: { info: (message) => log(message) },
  });

  const { state, path: statePath } = await deployToken({
    config,
    chain,
    store,
    metadataSha256,
    deploymentId: `smoke-bankrun-${Date.now()}`,
    logger: { info: (message) => log(message) },
  });

  if (state.status !== 'complete') {
    throw new Error(`deployment status is ${state.status}`);
  }
  for (const step of STEP_NAMES) {
    if (state.steps[step] !== 'done') {
      throw new Error(`step ${step} is ${state.steps[step]}`);
    }
  }

  log('');
  log('Independent verification');
  log('------------------------');
  await verifyState({ config, chain, state });

  const mint = await chain.getMint({ mint: state.mint });
  const account = await chain.getTokenAccount({ tokenAccount: state.tokenAccount });
  const metadata = await chain.getMetadataAccount({ mint: state.mint });
  const rawSupply = TOKEN_SUPPLY * 10n ** BigInt(TOKEN_DECIMALS);

  log(`Mint:             ${state.mint}`);
  log(`Mint decimals:    ${mint.decimals}`);
  log(`Mint supply:      ${mint.supply}`);
  log(`Mint authority:   ${mint.mintAuthority ?? 'none'}`);
  log(`Freeze authority: ${mint.freezeAuthority ?? 'none'}`);
  log(`Token account:    ${state.tokenAccount}`);
  log(`Token owner:      ${account.owner}`);
  log(`Token amount:     ${account.amount}`);
  log(`Metadata PDA:     ${state.metadata}`);
  log(`Metadata name:    ${metadata.name}`);
  log(`Metadata symbol:  ${metadata.symbol}`);
  log(`Metadata URI:     ${metadata.uri}`);
  log(`Update authority: ${metadata.updateAuthority}`);
  log('');

  const statuses = {};
  for (const [label, signature] of Object.entries(state.signatures)) {
    const status = await client.getTransactionStatus(signature);
    if (!status) {
      throw new Error(`transaction not found: ${label} ${signature}`);
    }
    if (status.err) {
      throw new Error(`transaction failed: ${label} ${signature} ${JSON.stringify(status.err)}`);
    }
    statuses[label] = signature;
    log(`${label}: ${signature} -> ok`);
  }

  if (mint.decimals !== TOKEN_DECIMALS) throw new Error('decimals mismatch');
  if (mint.supply !== rawSupply) throw new Error('supply mismatch');
  if (mint.mintAuthority !== null) throw new Error('mint authority not revoked');
  if (mint.freezeAuthority !== null) throw new Error('freeze authority not revoked');
  if (account.owner !== config.recipient) throw new Error('token owner mismatch');
  if (account.amount !== rawSupply) throw new Error('token amount mismatch');
  if (metadata.name !== TOKEN_NAME) throw new Error('metadata name mismatch');
  if (metadata.symbol !== TOKEN_SYMBOL) throw new Error('metadata symbol mismatch');
  if (metadata.uri !== METADATA_URI) throw new Error('metadata URI mismatch');
  if (metadata.updateAuthority !== config.updateAuthority) {
    throw new Error('metadata update authority mismatch');
  }
  if (metadata.isMutable !== true) throw new Error('metadata mutability mismatch');

  const stateText = fs.readFileSync(statePath, 'utf8');
  if (stateText.includes('secretKey')) throw new Error('state leaked a secret key');
  if (stateText.includes(payer.secretKey.toString())) {
    throw new Error('state leaked the payer secret key');
  }

  log('');
  log('All checks passed.');
  return {
    status: 'SMOKE_TEST_OK',
    timestamp: new Date().toISOString(),
    runtime: 'solana-bankrun 0.4.0',
    cluster: 'local-bankrun',
    engine: 'src/deploy/engine.js',
    metaplexProgram: PROGRAM_ID.toBase58(),
    payer: config.payer,
    recipient: config.recipient,
    mint: state.mint,
    tokenAccount: state.tokenAccount,
    metadata: state.metadata,
    statePath,
    token: {
      name: TOKEN_NAME,
      symbol: TOKEN_SYMBOL,
      decimals: TOKEN_DECIMALS,
      supply: TOKEN_SUPPLY.toString(),
      rawSupply: rawSupply.toString(),
      metadataUri: METADATA_URI,
      metadataSha256,
    },
    signatures: statuses,
    checks: {
      engineStepsComplete: true,
      verifyStatePassed: true,
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      supplyMatches: true,
      metadataMatches: true,
      stateHasNoSecrets: true,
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

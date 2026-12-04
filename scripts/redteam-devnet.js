#!/usr/bin/env node
/**
 * DevNet red-team smoke test for the deployed token authority model.
 *
 * By default this deploys a disposable "MTF Red Team" token with mint and
 * freeze authorities revoked, then sends transactions that should fail:
 * minting, freezing, re-enabling authorities, spending the recipient's
 * balance, closing the recipient's token account, and updating metadata.
 *
 * It never runs against the production MTF state. To reuse an existing
 * red-team token, pass a `redteam-*.json` state file created by this script.
 *
 * Run with:
 *   torsocks npm run redteam:devnet -- --confirm
 *   npm run redteam:devnet -- --state deployments/redteam-devnet-....json --confirm
 */
import 'dotenv/config';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  AuthorityType,
  createAssociatedTokenAccountInstruction,
  createCloseAccountInstruction,
  createFreezeAccountInstruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import {
  mplTokenMetadata,
  updateMetadataAccountV2,
} from '@metaplex-foundation/mpl-token-metadata';
import { keypairIdentity, publicKey } from '@metaplex-foundation/umi';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';

import { deployToken } from '../src/deploy/engine.js';
import { createWeb3Chain } from '../src/deploy/web3-chain.js';
import { toWeb3Instruction } from '../src/metaplex.js';
import {
  assertExpectedNetwork,
  assertRpcTransportSecurity,
} from '../src/network.js';
import { createStateStore } from '../src/state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RPC = 'https://api.devnet.solana.com';
const REDTEAM_NAME = 'MTF Red Team';
const REDTEAM_SYMBOL = 'MTFRT';
const REDTEAM_URI = 'https://example.com/mtf-redteam.json';
const REDTEAM_IMAGE = 'https://example.com/mtf-redteam.png';
const MIN_PAYER_LAMPORTS = 30_000_000; // 0.03 SOL for fees and rent.
const FAKE_METADATA_SHA256 = 'b'.repeat(64);

const ATTACK_NAMES = [
  'mintTo without mint authority',
  'freezeAccount without freeze authority',
  'setAuthority(MintTokens) without authority',
  'setAuthority(FreezeAccount) without authority',
  'transfer from recipient without owner signature',
  'close recipient token account without owner signature',
  'update metadata without update authority',
];

function printUsage() {
  console.log(`Usage:
  node scripts/redteam-devnet.js [options]

Options:
  --state <path>     Reuse a redteam-*.json state instead of deploying.
  --keypair <path>   Payer keypair (default: KEYPAIR_PATH or ./keypair.json).
  --rpc <url>        HTTPS RPC endpoint (default: state RPC or ${DEFAULT_RPC}).
  --report <path>    JSON report path (default: logs/redteam-devnet-....json).
  --confirm          Required to send DevNet transactions.
  --dry-run          Print the plan without deploying or sending.
  -h, --help         Show this help.

The script only accepts devnet states named redteam-*.json and only deploys
disposable tokens named "${REDTEAM_NAME}" / "${REDTEAM_SYMBOL}". Active
attacks are never run against the production MTF mint.`);
}

function parseArgs(argv) {
  const options = {
    state: null,
    keypair: process.env.KEYPAIR_PATH || './keypair.json',
    rpc: null,
    report: null,
    confirm: false,
    dryRun: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--state') {
      options.state = argv[++index];
    } else if (arg === '--keypair') {
      options.keypair = argv[++index];
    } else if (arg === '--rpc') {
      options.rpc = argv[++index];
    } else if (arg === '--report') {
      options.report = argv[++index];
    } else if (arg === '--confirm') {
      options.confirm = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!options.state && options.dryRun) {
    // A dry run can still show the default deployment plan without a state.
  }
  if (options.rpc) {
    assertRpcTransportSecurity(options.rpc);
  }
  return options;
}

function loadPayer(filePath, expectedAddress) {
  const resolved = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (error) {
    throw new Error(`unable to read payer keypair at ${resolved}: ${error.message}`);
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o600) {
    console.warn(
      `warning: ${resolved} has mode ${mode.toString(8)}, expected 600`,
    );
  }

  let secret;
  try {
    secret = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`invalid payer keypair at ${resolved}: ${error.message}`);
  }
  if (!Array.isArray(secret) || secret.length !== 64) {
    throw new Error(`payer keypair at ${resolved} must be a 64-byte JSON array`);
  }

  const payer = Keypair.fromSecretKey(Uint8Array.from(secret));
  if (expectedAddress && payer.publicKey.toBase58() !== expectedAddress) {
    throw new Error(
      `payer keypair ${payer.publicKey.toBase58()} does not match state payer ${expectedAddress}`,
    );
  }
  return payer;
}

function loadRedTeamState(filePath) {
  const resolved = path.resolve(filePath);
  const base = path.basename(resolved);
  if (!base.startsWith('redteam-') || !base.endsWith('.json')) {
    throw new Error(
      `refusing to use ${base}: expected a redteam-*.json state file`,
    );
  }

  let state;
  try {
    state = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`unable to read state at ${resolved}: ${error.message}`);
  }

  if (state.schemaVersion !== 1) {
    throw new Error(`unsupported state schema: ${state.schemaVersion}`);
  }
  if (state.cluster !== 'devnet') {
    throw new Error(`refusing to run on cluster ${state.cluster}: only devnet is allowed`);
  }
  if (state.status !== 'complete') {
    throw new Error(`state ${resolved} is not complete (status: ${state.status})`);
  }
  if (
    state.token?.name !== REDTEAM_NAME ||
    state.token?.symbol !== REDTEAM_SYMBOL
  ) {
    throw new Error(
      `refusing to use ${base}: expected ${REDTEAM_NAME} / ${REDTEAM_SYMBOL}`,
    );
  }

  for (const field of [
    'mint',
    'tokenAccount',
    'metadata',
    'payer',
    'recipient',
    'updateAuthority',
  ]) {
    if (!state[field]) {
      throw new Error(`state ${resolved} is missing ${field}`);
    }
  }

  return { state, path: resolved };
}

function lamportsToSol(lamports) {
  return (Number(lamports) / 1e9).toFixed(6);
}

function rawSupply(state) {
  return (
    BigInt(state.token.supply) * 10n ** BigInt(state.token.decimals)
  ).toString();
}

function formatError(error) {
  if (error === null || error === undefined) return 'none';
  if (typeof error === 'string') return error;
  return JSON.stringify(error);
}

function signaturePreview(signature) {
  if (!signature) return '-';
  return `${signature.slice(0, 8)}...${signature.slice(-8)}`;
}

async function retry(operation, label, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  }
  throw new Error(
    `${label} failed after ${attempts} attempts: ${lastError?.message ?? lastError}`,
  );
}

async function readSnapshot(chain, state) {
  const mint = await retry(
    () => chain.getMint({ mint: state.mint }),
    'read mint',
  );
  const tokenAccount = await retry(
    () => chain.getTokenAccount({ tokenAccount: state.tokenAccount }),
    'read token account',
  );
  const metadata = await retry(
    () => chain.getMetadataAccount({ mint: state.mint }),
    'read metadata',
  );

  if (!mint) throw new Error(`mint ${state.mint} was not found`);
  if (!tokenAccount) {
    throw new Error(`token account ${state.tokenAccount} was not found`);
  }
  if (!metadata) throw new Error(`metadata for ${state.mint} was not found`);

  return {
    mint: {
      address: mint.address,
      decimals: mint.decimals,
      supply: mint.supply.toString(),
      mintAuthority: mint.mintAuthority,
      freezeAuthority: mint.freezeAuthority,
    },
    tokenAccount: {
      address: tokenAccount.address,
      mint: tokenAccount.mint,
      owner: tokenAccount.owner,
      amount: tokenAccount.amount.toString(),
    },
    metadata: {
      address: metadata.address,
      name: metadata.name,
      symbol: metadata.symbol,
      uri: metadata.uri,
      updateAuthority: metadata.updateAuthority,
      isMutable: metadata.isMutable,
    },
  };
}

function assertSafeState(snapshot, state) {
  assert.equal(
    snapshot.mint.mintAuthority,
    null,
    'mint authority is not revoked',
  );
  assert.equal(
    snapshot.mint.freezeAuthority,
    null,
    'freeze authority is not revoked',
  );
  assert.equal(snapshot.mint.decimals, state.token.decimals);
  assert.equal(snapshot.mint.supply, rawSupply(state));
  assert.equal(snapshot.tokenAccount.owner, state.recipient);
  assert.equal(snapshot.tokenAccount.amount, rawSupply(state));
  assert.equal(snapshot.metadata.uri, state.token.metadataUri);
  assert.equal(snapshot.metadata.updateAuthority, state.updateAuthority);
  assert.equal(snapshot.metadata.isMutable, !state.immutableMetadata);
}

function buildMetadataUpdate({ attacker, rpcUrl, state }) {
  const umi = createUmi(rpcUrl).use(mplTokenMetadata());
  umi.use(
    keypairIdentity(umi.eddsa.createKeypairFromSecretKey(attacker.secretKey)),
  );

  const builder = updateMetadataAccountV2(umi, {
    metadata: publicKey(state.metadata),
    updateAuthority: umi.identity,
    data: {
      name: state.token.name,
      symbol: state.token.symbol,
      // Deliberately write the current URI. If this attack unexpectedly
      // succeeds, it rewrites the same value instead of pointing the
      // disposable token at an attacker-controlled document.
      uri: state.token.metadataUri,
      sellerFeeBasisPoints: 0,
      creators: null,
      collection: null,
      uses: null,
    },
  });

  return builder.getInstructions().map(toWeb3Instruction);
}

function buildAttacks({ attacker, attackerAta, rpcUrl, state }) {
  const mint = new PublicKey(state.mint);
  const tokenAccount = new PublicKey(state.tokenAccount);

  return [
    {
      name: 'mintTo without mint authority',
      instructions: [
        createMintToInstruction(mint, tokenAccount, attacker.publicKey, 1n),
      ],
    },
    {
      name: 'freezeAccount without freeze authority',
      instructions: [
        createFreezeAccountInstruction(tokenAccount, mint, attacker.publicKey),
      ],
    },
    {
      name: 'setAuthority(MintTokens) without authority',
      instructions: [
        createSetAuthorityInstruction(
          mint,
          attacker.publicKey,
          AuthorityType.MintTokens,
          attacker.publicKey,
        ),
      ],
    },
    {
      name: 'setAuthority(FreezeAccount) without authority',
      instructions: [
        createSetAuthorityInstruction(
          mint,
          attacker.publicKey,
          AuthorityType.FreezeAccount,
          attacker.publicKey,
        ),
      ],
    },
    {
      name: 'transfer from recipient without owner signature',
      instructions: [
        createTransferInstruction(
          tokenAccount,
          attackerAta,
          attacker.publicKey,
          1n,
        ),
      ],
    },
    {
      name: 'close recipient token account without owner signature',
      instructions: [
        createCloseAccountInstruction(
          tokenAccount,
          attacker.publicKey,
          attacker.publicKey,
        ),
      ],
    },
    {
      name: 'update metadata without update authority',
      instructions: buildMetadataUpdate({ attacker, rpcUrl, state }),
    },
  ];
}

async function waitForSignature({
  connection,
  signature,
  lastValidBlockHeight,
}) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const status = await retry(
      () =>
        connection.getSignatureStatus(signature, {
          searchTransactionHistory: true,
        }),
      'get signature status',
    );
    const value = status?.value;
    if (value?.err) {
      return { err: value.err, logs: [] };
    }
    if (
      value?.confirmationStatus === 'confirmed' ||
      value?.confirmationStatus === 'finalized'
    ) {
      return { err: null, logs: [] };
    }

    const blockHeight = await retry(
      () => connection.getBlockHeight('confirmed'),
      'get block height',
    );
    if (blockHeight > lastValidBlockHeight) {
      return { err: 'blockhash expired before confirmation', logs: [] };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { err: 'timed out waiting for confirmation', logs: [] };
}

async function sendTransaction({
  connection,
  payer,
  label,
  instructions,
  signers,
}) {
  const transaction = new Transaction().add(...instructions);
  transaction.feePayer = payer.publicKey;
  const latest = await retry(
    () => connection.getLatestBlockhash('confirmed'),
    'get latest blockhash',
  );
  transaction.recentBlockhash = latest.blockhash;
  transaction.sign(payer, ...signers);

  let signature;
  try {
    signature = await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: true,
      maxRetries: 3,
    });
  } catch (error) {
    return {
      label,
      signature: null,
      error: `send failed: ${error.message}`,
      logs: [],
      sent: false,
    };
  }

  let outcome;
  try {
    outcome = await waitForSignature({
      connection,
      signature,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    });
  } catch (error) {
    return {
      label,
      signature,
      error: `confirmation failed: ${error.message}`,
      logs: [],
      sent: true,
    };
  }

  if (outcome.err === null) {
    return { label, signature, error: null, logs: [], sent: true };
  }

  let logs = outcome.logs;
  try {
    const info = await connection.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    logs = info?.meta?.logMessages ?? [];
  } catch {
    // Logs are best-effort evidence.
  }

  return {
    label,
    signature,
    error: outcome.err,
    logs,
    sent: true,
  };
}

function isInstructionError(error) {
  return Boolean(
    error && typeof error === 'object' && 'InstructionError' in error,
  );
}

function classify(result) {
  if (!result.sent) return 'inconclusive';
  if (result.error === null) return 'unexpected-success';
  if (isInstructionError(result.error)) return 'failed-as-expected';
  return 'inconclusive';
}

async function deployRedTeam({ connection, payer, rpcUrl }) {
  const recipient = Keypair.generate();
  const updateAuthority = Keypair.generate();
  const config = {
    cluster: 'devnet',
    rpcUrl,
    payer: payer.publicKey.toBase58(),
    recipient: recipient.publicKey.toBase58(),
    updateAuthority: updateAuthority.publicKey.toBase58(),
    keypair: payer,
    decimals: 6,
    supply: '1000',
    metadataUri: REDTEAM_URI,
    revokeMintAuthority: true,
    revokeFreezeAuthority: true,
    immutableMetadata: false,
    token: {
      name: REDTEAM_NAME,
      symbol: REDTEAM_SYMBOL,
      description: 'Disposable DevNet security test token. No value.',
      image: REDTEAM_IMAGE,
    },
  };

  const store = createStateStore({
    stateDir: path.join(ROOT, 'deployments'),
  });
  const chain = createWeb3Chain({ connection, config });
  const deploymentId = `redteam-devnet-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2, 8)}`;

  console.log(
    `Deploying disposable ${REDTEAM_NAME} / ${REDTEAM_SYMBOL} token on devnet...`,
  );
  const { state, path: statePath } = await deployToken({
    config,
    chain,
    store,
    metadataSha256: FAKE_METADATA_SHA256,
    deploymentId,
    logger: { info: (message) => console.log(message) },
  });

  return { state, statePath, chain, recipient, updateAuthority };
}

function reportPath(options) {
  if (options.report) return path.resolve(options.report);
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  return path.join(ROOT, 'logs', `redteam-devnet-${stamp}.json`);
}

function writeReport(filePath, report) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

function printPlan({ state, statePath, payer, rpcUrl }) {
  console.log('MTF DevNet red-team');
  console.log(`Mode: ${state ? 'existing red-team state' : 'deploy a disposable red-team token'}`);
  console.log(`Payer: ${payer.publicKey.toBase58()}`);
  console.log(`RPC host: ${new URL(rpcUrl).host}`);
  if (state) {
    console.log(`State: ${statePath}`);
    console.log(`Mint: ${state.mint}`);
    console.log(`Token account: ${state.tokenAccount}`);
    console.log(`Metadata: ${state.metadata}`);
    console.log(`Recipient: ${state.recipient}`);
  } else {
    console.log(`Token: ${REDTEAM_NAME} / ${REDTEAM_SYMBOL}`);
    console.log('Supply: 1000; mint and freeze authorities revoked');
    console.log('State directory: deployments/ (redteam-*.json)');
  }
  console.log('Attacks that must fail:');
  for (const name of ATTACK_NAMES) {
    console.log(`- ${name}`);
  }
  console.log('No transactions sent (dry run).');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let state;
  let statePath;

  if (options.state) {
    ({ state, path: statePath } = loadRedTeamState(options.state));
  }

  const payer = loadPayer(options.keypair, state?.payer);
  const rpcUrl =
    options.rpc ||
    state?.rpc?.url ||
    process.env.RPC_URL ||
    DEFAULT_RPC;
  assertRpcTransportSecurity(rpcUrl);

  if (options.dryRun) {
    printPlan({ state, statePath, payer, rpcUrl });
    return;
  }

  if (!options.confirm) {
    throw new Error(
      'refusing to send DevNet transactions without --confirm; use --dry-run to preview',
    );
  }

  const connection = new Connection(rpcUrl, 'confirmed');
  const genesisHash = await retry(
    () => connection.getGenesisHash(),
    'get genesis hash',
  );
  assertExpectedNetwork({
    expectedCluster: 'devnet',
    genesisHash,
    rpcUrl,
  });

  const payerBalance = await retry(
    () => connection.getBalance(payer.publicKey, 'confirmed'),
    'get payer balance',
  );
  console.log(
    `Payer: ${payer.publicKey.toBase58()} (${lamportsToSol(payerBalance)} SOL)`,
  );
  if (payerBalance < MIN_PAYER_LAMPORTS) {
    throw new Error(
      `payer needs at least ${lamportsToSol(MIN_PAYER_LAMPORTS)} SOL for fees and rent`,
    );
  }

  let chain;
  if (!state) {
    const deployed = await deployRedTeam({ connection, payer, rpcUrl });
    state = deployed.state;
    statePath = deployed.statePath;
    chain = deployed.chain;
    console.log(`Red-team state: ${statePath}`);
  } else {
    chain = createWeb3Chain({
      connection,
      config: { keypair: payer, rpcUrl },
    });
  }

  const before = await readSnapshot(chain, state);
  assertSafeState(before, state);
  console.log(
    `Target verified: ${state.mint} has no mint/freeze authority and a fixed supply.`,
  );

  const attacker = Keypair.generate();
  const attackerAta = getAssociatedTokenAddressSync(
    new PublicKey(state.mint),
    attacker.publicKey,
  );

  const setup = await sendTransaction({
    connection,
    payer,
    label: 'create attacker token account',
    instructions: [
      createAssociatedTokenAccountInstruction(
        payer.publicKey,
        attackerAta,
        attacker.publicKey,
        new PublicKey(state.mint),
      ),
    ],
    signers: [],
  });
  if (setup.error !== null) {
    throw new Error(`unable to create attacker token account: ${formatError(setup.error)}`);
  }

  const attacks = buildAttacks({
    attacker,
    attackerAta,
    rpcUrl,
    state,
  });
  const results = [];
  for (const attack of attacks) {
    const result = await sendTransaction({
      connection,
      payer,
      label: attack.name,
      instructions: attack.instructions,
      signers: [attacker],
    });
    const outcome = classify(result);
    results.push({ ...result, outcome });
    console.log(
      `${outcome === 'failed-as-expected' ? 'PASS' : 'CHECK'} ${attack.name} (${signaturePreview(result.signature)})`,
    );
    if (outcome === 'inconclusive') {
      console.log(`      reason: ${formatError(result.error)}`);
      for (const line of result.logs.slice(-3)) {
        console.log(`      ${line}`);
      }
    }
  }

  let after = null;
  let snapshotError = null;
  try {
    after = await readSnapshot(chain, state);
  } catch (error) {
    snapshotError = error.message;
  }

  const cleanup = await sendTransaction({
    connection,
    payer,
    label: 'close attacker token account',
    instructions: [
      createCloseAccountInstruction(
        attackerAta,
        payer.publicKey,
        attacker.publicKey,
      ),
    ],
    signers: [attacker],
  });
  if (cleanup.error !== null) {
    console.warn(
      `warning: could not close attacker token account: ${formatError(cleanup.error)}`,
    );
  }

  const unexpected = results.filter(
    (result) => result.outcome === 'unexpected-success',
  );
  const inconclusive = results.filter(
    (result) => result.outcome === 'inconclusive',
  );
  const failedAsExpected = results.filter(
    (result) => result.outcome === 'failed-as-expected',
  );
  const snapshotUnchanged =
    after !== null && isDeepStrictEqual(after, before);
  const verdict =
    unexpected.length === 0 &&
    inconclusive.length === 0 &&
    snapshotUnchanged &&
    snapshotError === null
      ? 'pass'
      : 'fail';

  const generatedAt = new Date().toISOString();
  const resolvedReportPath = reportPath(options);
  const report = {
    schemaVersion: 1,
    generatedAt,
    verdict,
    cluster: state.cluster,
    rpcHost: new URL(rpcUrl).host,
    statePath,
    payer: payer.publicKey.toBase58(),
    attacker: attacker.publicKey.toBase58(),
    target: {
      mint: state.mint,
      tokenAccount: state.tokenAccount,
      metadata: state.metadata,
      recipient: state.recipient,
      updateAuthority: state.updateAuthority,
      token: state.token,
    },
    before,
    after,
    snapshotError,
    snapshotUnchanged,
    setup: {
      signature: setup.signature,
      error: setup.error,
    },
    cleanup: {
      signature: cleanup.signature,
      error: cleanup.error,
    },
    results,
    summary: {
      failedAsExpected: failedAsExpected.length,
      unexpectedSuccess: unexpected.length,
      inconclusive: inconclusive.length,
    },
  };
  writeReport(resolvedReportPath, report);

  console.log('');
  console.log('Summary');
  console.log(`  failed as expected: ${failedAsExpected.length}`);
  console.log(`  unexpected success: ${unexpected.length}`);
  console.log(`  inconclusive: ${inconclusive.length}`);
  console.log(`  state unchanged: ${snapshotUnchanged ? 'yes' : 'no'}`);
  if (snapshotError) console.log(`  snapshot error: ${snapshotError}`);
  console.log(`  verdict: ${verdict.toUpperCase()}`);
  console.log(`  report: ${resolvedReportPath}`);

  if (verdict !== 'pass') {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`redteam: ${error.message}`);
  process.exitCode = 1;
});

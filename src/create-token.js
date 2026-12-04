#!/usr/bin/env node
/**
 * MtF Coin deployment entry point.
 *
 * Safety order:
 *   1. validate local config and token identity
 *   2. connect and verify the chain by genesis hash
 *   3. preflight the public metadata document
 *   4. create a per-run state file (never overwrite)
 *   5. run the resumable deployment engine
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Connection,
  LAMPORTS_PER_SOL,
  PublicKey,
} from '@solana/web3.js';

import {
  ROOT,
  loadConfig,
  printHelp,
} from './config.js';
import { createWeb3Chain } from './deploy/web3-chain.js';
import { deployToken } from './deploy/engine.js';
import {
  buildMetadataDocument,
  metadataHash,
  preflightMetadata,
  validateMetadataDocument,
} from './metadata.js';
import {
  assertExpectedNetwork,
  assertMainnetConfirmation,
  getGenesisHash,
} from './network.js';
import {
  createDeploymentId,
  createStateStore,
  redactRpcUrl,
} from './state.js';

const PACKAGE = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const METADATA_FILE = path.join(ROOT, 'metadata', 'token.json');
const MIN_BALANCE_LAMPORTS = 0.03 * LAMPORTS_PER_SOL;

function log(message = '') {
  console.log(message);
}

function rpcLabel(config) {
  const redacted = redactRpcUrl(config.rpcUrl);
  if (redacted.custom) {
    return 'custom endpoint (URL redacted; set RPC_URL to reuse)';
  }
  return redacted.url;
}

function authorityLabel({ revoke, recipient }) {
  return revoke ? 'revoke' : `transfer to ${recipient}`;
}

function explorerUrl(cluster, mint) {
  if (cluster === 'local') {
    return null;
  }
  const suffix = cluster === 'mainnet-beta' ? '' : `?cluster=${cluster}`;
  return `https://explorer.solana.com/address/${mint}${suffix}`;
}

function deployHint(cluster) {
  if (cluster === 'devnet') {
    return 'Deploy with: npm run create:devnet';
  }
  if (cluster === 'mainnet-beta') {
    return 'Deploy with: npm run create:mainnet';
  }
  return `Deploy with: node src/create-token.js --${cluster} --confirm`;
}

function printPlan(config) {
  log('MtF Coin deployment plan');
  log('========================');
  log(`Token:            ${config.name} (${config.symbol})`);
  log(`Decimals:         ${config.decimals}`);
  log(`Supply:           ${config.supply}`);
  log(`Cluster:          ${config.cluster}`);
  log(`RPC:              ${rpcLabel(config)}`);
  log(`Payer:            ${config.payer}`);
  log(`Recipient:        ${config.recipient}`);
  log(`Update authority: ${config.updateAuthority}`);
  log(`Mint authority:   ${authorityLabel({
    revoke: config.revokeMintAuthority,
    recipient: config.recipient,
  })}`);
  log(`Freeze authority: ${authorityLabel({
    revoke: config.revokeFreezeAuthority,
    recipient: config.recipient,
  })}`);
  log(`Metadata mutable: ${config.immutableMetadata ? 'no' : 'yes'}`);
  log(`Metadata URI:     ${config.metadataUri}`);
  log(`Image:            ${config.image}`);
  log(`State directory:  ${config.stateDir}`);
  if (config.resumePath) {
    log(`Resume state:     ${config.resumePath}`);
  }
  for (const warning of config.warnings) {
    log(`WARNING: ${warning}`);
  }
}

function loadCanonicalMetadata(config) {
  let raw;
  try {
    raw = fs.readFileSync(METADATA_FILE, 'utf8');
  } catch (error) {
    throw new Error(
      `unable to read ${METADATA_FILE}: ${error.message}. Run "npm run metadata:build" first.`,
    );
  }

  let document;
  try {
    document = JSON.parse(raw);
  } catch {
    throw new Error(`${METADATA_FILE} is not valid JSON`);
  }

  validateMetadataDocument(document, config.token);
  const expected = buildMetadataDocument(config.token);
  if (metadataHash(document) !== metadataHash(expected)) {
    throw new Error(
      'metadata/token.json does not match token.config.json; run "npm run metadata:build" and commit the result',
    );
  }

  return { document, sha256: metadataHash(document) };
}

async function resolveMetadata(config, { allowRemoteFailure = false } = {}) {
  const local = loadCanonicalMetadata(config);

  // A local validator intentionally has no public HTTPS metadata host. The
  // local file is still checked against token.config.json before use.
  if (config.cluster === 'local' && process.env.SKIP_METADATA_PREFLIGHT === '1') {
    log('Metadata:         local preflight only (SKIP_METADATA_PREFLIGHT=1)');
    return local;
  }

  try {
    log('Preflight:        fetching public metadata...');
    const remote = await preflightMetadata({
      token: { ...config.token, metadataUri: config.metadataUri },
      expectedDocument: local.document,
      metadataUri: config.metadataUri,
    });
    log(`Metadata SHA-256: ${remote.sha256}`);
    return remote;
  } catch (error) {
    if (allowRemoteFailure) {
      log(`WARNING: metadata preflight failed: ${error.message}`);
      log('Dry-run continues with the local metadata document.');
      return local;
    }
    throw new Error(
      `metadata preflight failed: ${error.message}. ` +
        'The metadata URI must be public HTTPS and match metadata/token.json.',
    );
  }
}

async function confirmNetwork(config, connection) {
  let genesisHash;
  try {
    genesisHash = await getGenesisHash(connection);
  } catch (error) {
    throw new Error(`unable to read genesis hash from RPC: ${error.message}`);
  }

  const network = assertExpectedNetwork({
    expectedCluster: config.cluster,
    genesisHash,
    rpcUrl: config.rpcUrl,
  });

  if (network.isMainnet) {
    assertMainnetConfirmation({
      genesisHash,
      iMeanMainnet: process.env.I_MEAN_MAINNET,
    });
  }

  log(`Genesis hash:     ${genesisHash}`);
  log(`Verified network: ${network.actualCluster}`);
  return network;
}

async function ensureBalance(connection, config) {
  const payer = new PublicKey(config.payer);
  let balance = await connection.getBalance(payer, 'confirmed');
  log(`Payer balance:    ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL`);

  if (balance >= MIN_BALANCE_LAMPORTS) {
    return;
  }

  if (!config.airdrop) {
    throw new Error(
      `payer ${config.payer} has ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL; ` +
        `at least ${(MIN_BALANCE_LAMPORTS / LAMPORTS_PER_SOL).toFixed(2)} SOL is required. ` +
        'Fund the payer or rerun with --airdrop on devnet.',
    );
  }

  if (!['devnet', 'testnet', 'local'].includes(config.cluster)) {
    throw new Error('--airdrop is only available on devnet, testnet, or local');
  }

  log('Requesting a devnet airdrop...');
  const signature = await connection.requestAirdrop(payer, LAMPORTS_PER_SOL);
  await connection.confirmTransaction(signature, 'confirmed');
  balance = await connection.getBalance(payer, 'confirmed');
  log(`Payer balance:    ${(balance / LAMPORTS_PER_SOL).toFixed(6)} SOL`);
  if (balance < MIN_BALANCE_LAMPORTS) {
    throw new Error('airdrop did not provide enough SOL; fund the payer manually');
  }
}

function printResult(result, config) {
  const { state, path: statePath } = result;
  log('');
  log('Deployment complete');
  log('===================');
  log(`State file:       ${statePath}`);
  log(`Mint:             ${state.mint}`);
  log(`Token account:    ${state.tokenAccount}`);
  log(`Metadata account: ${state.metadata}`);
  log(`Metadata SHA-256: ${state.token.metadataSha256}`);
  log(`Mint authority:   ${state.expectedAuthorities.mint ?? 'revoked'}`);
  log(`Freeze authority: ${state.expectedAuthorities.freeze ?? 'revoked'}`);
  log('');
  log('Transaction signatures');
  log('----------------------');
  for (const [name, signature] of Object.entries(state.signatures)) {
    log(`${name}: ${signature}`);
  }

  const explorer = explorerUrl(config.cluster, state.mint);
  if (explorer) {
    log('');
    log(`Explorer: ${explorer}`);
  }

  log('');
  log('Next steps:');
  log(`  1. Verify independently: npm run verify -- ${JSON.stringify(statePath)}`);
  log('  2. Keep the state file; do not rerun the deployment to "fix" it.');
  log('  3. Publish the mint address only after verification.');
  if (config.cluster === 'mainnet-beta') {
    log('  4. Complete docs/MAINNET_CHECKLIST.md before announcing.');
  }
}

async function main() {
  const config = loadConfig();

  if (config.help) {
    printHelp();
    return;
  }
  if (config.version) {
    log(PACKAGE.version);
    return;
  }

  printPlan(config);
  log('');

  const localMetadata = loadCanonicalMetadata(config);
  log(`Local metadata:   ${localMetadata.sha256}`);

  if (!config.isRealRun) {
    await resolveMetadata(config, { allowRemoteFailure: true });
    log('');
    log('Dry run complete. No transaction was sent.');
    log(deployHint(config.cluster));
    if (config.cluster === 'mainnet-beta') {
      log('Mainnet also requires I_MEAN_MAINNET=yes in the environment.');
    }
    return;
  }

  const connection = new Connection(config.rpcUrl, 'confirmed');
  await confirmNetwork(config, connection);
  const metadata = await resolveMetadata(config);
  await ensureBalance(connection, config);

  const store = createStateStore({ stateDir: config.stateDir });
  let loadedState;
  let deploymentId;
  if (config.resumePath) {
    loadedState = store.load(config.resumePath);
    log(`Resuming:         ${config.resumePath}`);
  } else {
    deploymentId = createDeploymentId({ cluster: config.cluster });
    log(`Deployment ID:    ${deploymentId}`);
  }

  const chain = createWeb3Chain({ connection, config });

  let result;
  try {
    result = await deployToken({
      config,
      chain,
      store,
      metadataSha256: metadata.sha256,
      state: loadedState,
      statePath: config.resumePath,
      deploymentId,
      logger: { info: (message) => log(message) },
    });
  } catch (error) {
    // The engine has already persisted a failed state and the failing step.
    log('');
    log(`Deployment failed: ${error.message}`);
    log('No second deployment was started. Inspect the state file and resume');
    log('with --resume <state-file> when the cause is fixed.');
    throw error;
  }

  printResult(result, config);
}

try {
  await main();
} catch (error) {
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  if (process.env.DEBUG) {
    console.error(error instanceof Error ? error.stack : error);
  }
  process.exitCode = 1;
}

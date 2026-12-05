#!/usr/bin/env node
/**
 * Guarded SPL Token inflation tool for a retained mint authority.
 *
 * Safety order:
 *   1. load the deployment state (or explicit mint) and authority keypair
 *   2. verify the RPC genesis hash against the selected cluster
 *   3. read the mint and require the loaded keypair to be the mint authority
 *   4. verify decimals, compute a raw u64 amount, and enforce an optional cap
 *   5. create the destination ATA if missing and send mintTo (only with --confirm)
 *   6. re-read supply and destination balance, then write a redacted audit log
 */
import fs from 'node:fs';
import path from 'node:path';

import { ACCOUNT_SIZE } from '@solana/spl-token';
import { Connection } from '@solana/web3.js';

import { createWeb3Chain } from '../src/deploy/web3-chain.js';
import {
  assertSufficientFeeBalance,
  buildMintAuditRecord,
  executeMintMore,
  formatRawAmount,
  prepareMintMore,
  redactErrorText,
  requiredFeeLamports,
  resolveMintMoreOptions,
  writeMintAuditLog,
} from '../src/mint-more.js';
import {
  assertExpectedNetwork,
  assertMainnetConfirmation,
  getGenesisHash,
} from '../src/network.js';
import { redactRpcUrl } from '../src/state.js';

const PACKAGE = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const SOL_DIVISOR = 1_000_000_000;

function log(message = '') {
  console.log(message);
}

function rpcLabel(rpcUrl) {
  const redacted = redactRpcUrl(rpcUrl);
  if (redacted.custom) {
    return 'custom endpoint (URL redacted; set RPC_URL or --rpc to reuse)';
  }
  return redacted.url;
}

function formatSol(lamports) {
  return (Number(lamports) / SOL_DIVISOR).toFixed(6);
}

function explorerTxUrl(cluster, signature) {
  if (cluster === 'local' || !signature) {
    return null;
  }
  const suffix = cluster === 'mainnet-beta' ? '' : `?cluster=${cluster}`;
  return `https://explorer.solana.com/tx/${signature}${suffix}`;
}

function printHelp() {
  log(`MtF Coin mint-more

Usage:
  npm run mint:more -- --state <state.json> --to <wallet> --amount <uiAmount> --keypair <authority.json> --confirm
  npm run mint:more -- --mint <pubkey> --to <wallet> --amount <uiAmount> --keypair <authority.json> --devnet --confirm

Flags:
  --state <path>       Complete deployment state (supplies mint, cluster, decimals)
  --mint <pubkey>      Mint address; use instead of --state
  --to <pubkey>        Recipient wallet; its ATA is created if missing
  --amount <uiAmount>  Human-readable amount, e.g. 250000 or 250.5
  --max-supply <n>     Optional total-supply cap in UI units
  --keypair <path>     Mint-authority keypair JSON (mode 600)
  --rpc <url>          RPC endpoint; custom URLs are redacted in logs
  --devnet             Use devnet
  --mainnet            Use mainnet-beta
  --testnet            Use testnet
  --local              Use http://127.0.0.1:8899
  --decimals <n>       Expected decimals; verified against the mint
  --confirm            Required to create the ATA and send mintTo
  -h, --help           Show this help
  -v, --version        Show the version

Safety:
  - Exactly one of --state or --mint is required.
  - Without --confirm this is a read-only preflight; nothing is created or sent.
  - The loaded keypair must match the on-chain mint authority.
  - This tool only supports a single-keypair authority. If the mint authority
    is a Squads v4 vault PDA, use: npm run squads:mint -- --help
  - The authority keypair pays fees and ATA rent; keep a small SOL balance.
  - Mint decimals and the u64 amount are checked before sending.
  - A mainnet send requires both --confirm and I_MEAN_MAINNET=yes.
  - The RPC genesis hash must match the selected cluster.
  - An audit log is written to logs/mint-more-<timestamp>.json (mode 0600).
`);
}

function printPlan(options) {
  log('MtF Coin mint-more');
  log('==================');
  log(`Cluster:           ${options.cluster}`);
  log(`RPC:               ${rpcLabel(options.rpcUrl)}`);
  if (options.statePath) {
    log(`State:             ${options.statePath}`);
  }
  log(`Mint:              ${options.mint}`);
  log(`Authority:         ${options.authority.publicKey.toBase58()}`);
  log(`Recipient:         ${options.to}`);
  log(`Amount (UI):       ${options.amount}`);
  log(`Max supply (UI):   ${options.maxSupply ?? 'none'}`);
  log(`Expected decimals: ${options.expectedDecimals ?? 'on-chain'}`);
  log(`Mode:              ${options.confirm ? 'SEND' : 'read-only preflight'}`);
  for (const warning of options.warnings) {
    log(`WARNING: ${warning}`);
  }
}

function printPreparedPlan(plan) {
  log('');
  log('Prepared mint');
  log('-------------');
  log(`Decimals:          ${plan.decimals}`);
  log(`Amount:            ${plan.amountUi} (${plan.rawAmount} raw)`);
  log(
    `Supply before:     ${formatRawAmount(plan.supplyBefore, plan.decimals)} (${plan.supplyBefore} raw)`,
  );
  log(
    `Supply after:      ${formatRawAmount(plan.supplyAfter, plan.decimals)} (${plan.supplyAfter} raw)`,
  );
  if (plan.maxSupplyRaw !== null) {
    log(
      `Max supply:        ${plan.maxSupplyUi} (${plan.maxSupplyRaw} raw)`,
    );
  }
  log(
    `Destination ATA:   ${plan.destination} (${plan.destinationExists ? 'existing' : 'will be created'})`,
  );
  log(`Destination bal:   ${plan.destinationBefore} raw before`);
}

function printResult(result, auditPath, cluster) {
  log('');
  log('Mint complete');
  log('=============');
  log(`Mint:              ${result.mint}`);
  log(`Authority:         ${result.authority}`);
  log(`Recipient:         ${result.recipient}`);
  log(
    `Destination ATA:   ${result.destination} (${result.createdAta ? 'created' : 'existing'})`,
  );
  log(`Amount:            ${result.amountUi} (${result.rawAmount} raw)`);
  log(
    `Supply before:     ${formatRawAmount(result.supply.before, result.decimals)} (${result.supply.before} raw)`,
  );
  log(
    `Supply after:      ${formatRawAmount(result.supply.after, result.decimals)} (${result.supply.after} raw)`,
  );
  log(
    `Supply delta:      ${formatRawAmount(result.supply.delta, result.decimals)} (${result.supply.delta} raw)`,
  );
  log(
    `Destination after: ${formatRawAmount(result.destinationBalance.after, result.decimals)} (${result.destinationBalance.after} raw)`,
  );
  if (result.tokenAccountSignature) {
    log(`ATA transaction:   ${result.tokenAccountSignature}`);
  }
  log(`Mint transaction:  ${result.signature}`);
  log('');
  if (auditPath) {
    log(`Audit log:         ${auditPath}`);
  } else {
    log('WARNING: the transaction landed but the audit log could not be written.');
    log('Record the mint address, amount, supply, and signature manually.');
  }

  const explorer = explorerTxUrl(cluster, result.signature);
  if (explorer) {
    log(`Explorer:          ${explorer}`);
  }
  log('');
  log('Next: verify the new supply with a second RPC or explorer before');
  log('publishing an inflation announcement. Keep the audit log with the');
  log('deployment records.');
}

async function ensureFeeBalance({ connection, authority, plan }) {
  const rentLamports = plan.destinationExists
    ? 0n
    : BigInt(await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE));
  const required = requiredFeeLamports({
    destinationExists: plan.destinationExists,
    rentLamports,
  });

  const balance = BigInt(
    await connection.getBalance(authority.publicKey, 'confirmed'),
  );
  log(
    `Authority balance: ${formatSol(balance)} SOL (need at least ${formatSol(required)} for fees${plan.destinationExists ? '' : ' and ATA rent'})`,
  );
  assertSufficientFeeBalance({
    balance,
    required,
    authority: authority.publicKey.toBase58(),
    purpose: plan.destinationExists ? 'fees' : 'fees and ATA rent',
  });
}

async function main() {
  const options = resolveMintMoreOptions();

  if (options.help) {
    printHelp();
    return;
  }
  if (options.version) {
    log(PACKAGE.version);
    return;
  }

  printPlan(options);
  log('');

  const connection = new Connection(options.rpcUrl, 'confirmed');
  let genesisHash;
  try {
    genesisHash = await getGenesisHash(connection);
  } catch (error) {
    throw new Error(`unable to read genesis hash from RPC: ${error.message}`);
  }

  const network = assertExpectedNetwork({
    expectedCluster: options.cluster,
    genesisHash,
    rpcUrl: options.rpcUrl,
  });
  if (network.isMainnet && options.confirm) {
    assertMainnetConfirmation({
      genesisHash,
      iMeanMainnet: process.env.I_MEAN_MAINNET,
    });
  }
  log(`Genesis hash:      ${genesisHash}`);
  log(`Verified network:  ${network.actualCluster}`);

  const chain = createWeb3Chain({
    connection,
    config: {
      rpcUrl: options.rpcUrl,
      keypair: options.authority,
    },
    logger: { info: (message) => log(message) },
  });

  const plan = await prepareMintMore({
    chain,
    authority: options.authority,
    mint: options.mint,
    recipient: options.to,
    amount: options.amount,
    expectedDecimals: options.expectedDecimals,
    maxSupply: options.maxSupply,
  });
  printPreparedPlan(plan);

  if (!options.confirm) {
    log('');
    log('Read-only preflight complete. No token account was created and no transaction was sent.');
    log('Re-run with --confirm to create the ATA and send mintTo.');
    if (network.isMainnet) {
      log('Mainnet sends also require I_MEAN_MAINNET=yes in the environment.');
    }
    return;
  }

  await ensureFeeBalance({
    connection,
    authority: options.authority,
    plan,
  });

  let result;
  try {
    result = await executeMintMore({
      chain,
      authority: options.authority,
      plan,
    });
  } catch (error) {
    if (error.mintMore) {
      const record = buildMintAuditRecord({
        cluster: network.actualCluster,
        rpcUrl: options.rpcUrl,
        plan,
        result: error.mintMore,
        status: 'failed',
        error: error.message,
      });
      try {
        const auditPath = writeMintAuditLog({
          auditDir: path.resolve(options.cwd, 'logs'),
          record,
        });
        log(`Audit log (failed): ${auditPath}`);
      } catch (auditError) {
        log(
          `WARNING: failed to write the failed-mint audit log: ${redactErrorText(auditError.message)}`,
        );
      }
    }
    throw error;
  }

  const record = buildMintAuditRecord({
    cluster: network.actualCluster,
    rpcUrl: options.rpcUrl,
    plan,
    result,
  });
  let auditPath = null;
  try {
    auditPath = writeMintAuditLog({
      auditDir: path.resolve(options.cwd, 'logs'),
      record,
    });
  } catch (auditError) {
    log(
      `WARNING: failed to write the audit log: ${redactErrorText(auditError.message)}`,
    );
  }

  printResult(result, auditPath, network.actualCluster);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`ERROR: ${redactErrorText(message)}`);
  if (process.env.DEBUG) {
    console.error(error instanceof Error ? error.stack : error);
  }
  process.exitCode = 1;
}

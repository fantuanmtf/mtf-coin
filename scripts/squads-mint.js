#!/usr/bin/env node
/**
 * Squads v4 multisig SPL inflation CLI.
 *
 * The mint authority must be a Squads vault PDA. Actions:
 *   status  - read-only multisig, vault, mint, and proposal inspection
 *   propose - create a vault transaction + proposal to mint SPL tokens
 *   approve - add one or more member approvals
 *   execute - execute an approved proposal and verify the supply delta
 *
 * Every send uses HTTP polling (no WebSocket), verifies the genesis hash,
 * refuses mainnet without --confirm and I_MEAN_MAINNET=yes, and writes a
 * redacted mode-0600 audit record under logs/.
 */
import fs from 'node:fs';
import path from 'node:path';

import { Connection } from '@solana/web3.js';

import { formatRawAmount, redactErrorText } from '../src/mint-more.js';
import {
  assertExpectedNetwork,
  assertMainnetConfirmation,
  getGenesisHash,
} from '../src/network.js';
import {
  approveSquadsMint,
  assertVaultPda,
  executeSquadsMint,
  proposeSquadsMint,
  readMintInfo,
  readMultisigAccount,
  readSquadsMintPlan,
  readSquadsProposal,
  readTokenAccountOrNull,
  resolveSquadsMintOptions,
  retryRpc,
} from '../src/squads-mint.js';
import { redactRpcUrl } from '../src/state.js';
import { deriveAssociatedTokenAddress } from '../src/token-accounts.js';

const PACKAGE = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const SOL_DIVISOR = 1_000_000_000;

function log(message = '') {
  console.log(message);
}

const auditLogger = {
  info: (message) => log(message),
  error: (message) => console.error(message),
};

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
  log(`MtF Coin Squads mint
====================

Usage:
  npm run squads:mint -- status  --multisig <pda> [--mint <mint>] [--to <wallet>] [--transaction-index <n>]
  npm run squads:mint -- propose --multisig <pda> --mint <mint> --to <wallet> --amount <uiAmount> --keypair <member.json> [--payer <payer.json>] [--max-supply <n>] --confirm
  npm run squads:mint -- approve --multisig <pda> --transaction-index <n> --keypair <member.json> [--keypair <member2.json>] --confirm
  npm run squads:mint -- execute --multisig <pda> --transaction-index <n> --keypair <member.json> [--payer <payer.json>] --confirm

Common flags:
  --multisig <pda>         Squads v4 multisig account
  --vault <pda>            Optional; must match the derived vault PDA
  --vault-index <n>        Vault index (default 0)
  --keypair <path>         Member keypair JSON (repeatable for approve)
  --payer <path>           Fee/rent payer; defaults to the first --keypair
  --rpc <url>              RPC endpoint; custom URLs are redacted in logs
  --devnet                 Use devnet (default)
  --mainnet                Use mainnet-beta
  --testnet                Use testnet
  --local                  Use http://127.0.0.1:8899
  --transaction-index <n>  Squads transaction/proposal index
  --memo <text>            Optional memo on proposal create/approve
  --audit-dir <path>       Audit directory (default logs/)
  -h, --help               Show this help
  -v, --version            Show the version

Propose flags:
  --mint <pubkey>          SPL mint whose authority is the vault PDA
  --to <pubkey>            Recipient wallet
  --amount <uiAmount>      Human-readable amount, e.g. 250000 or 250.5
  --max-supply <n>         Optional total-supply cap in UI units
  --no-create-ata          Refuse to create a missing recipient ATA

Safety:
  - The vault PDA must equal the on-chain mint authority.
  - Propose decodes the resulting on-chain proposal and checks mint,
    destination, and amount before reporting success.
  - Approve/execute decode the on-chain vault transaction; the mint and
    amount are not taken from the command line.
  - Execute re-reads supply and the destination balance and requires an
    exact delta.
  - A mainnet send requires --confirm and I_MEAN_MAINNET=yes.
  - The RPC genesis hash must match the selected cluster.
  - Audit records are written to logs/squads-mint-<timestamp>.json
    (mode 0600) without private keys or custom RPC URLs.
`);
}

function printHeader(options, network) {
  log('MtF Coin Squads mint');
  log('====================');
  log(`Action:           ${options.action}`);
  log(`Cluster:          ${options.cluster}`);
  log(`RPC:              ${rpcLabel(options.rpcUrl)}`);
  log(`Genesis:          ${network.genesisHash}`);
  log(`Verified network: ${network.actualCluster}`);
  log(`Multisig:         ${options.multisig}`);
  log(`Vault index:      ${options.vaultIndex}`);
  if (options.vault) {
    log(`Vault:            ${options.vault}`);
  }
  for (const warning of options.warnings) {
    log(`WARNING: ${warning}`);
  }
  log('');
}

function printMintPlan(plan) {
  log('Prepared proposal');
  log('-----------------');
  log(`Vault:            ${plan.vaultPda}`);
  log(`Vault ATA:        ${plan.vaultAta}`);
  log(`Mint:             ${plan.mint}`);
  log(`Decimals:         ${plan.decimals}`);
  log(`Recipient:        ${plan.recipient}`);
  log(
    `Destination ATA:  ${plan.destination} (${plan.destinationExists ? 'existing' : 'will be created'})`,
  );
  log(`Amount:           ${plan.amountUi} (${plan.rawAmount} raw)`);
  log(
    `Supply before:    ${formatRawAmount(plan.supplyBefore, plan.decimals)} (${plan.supplyBefore} raw)`,
  );
  log(
    `Supply after:     ${formatRawAmount(plan.supplyAfter, plan.decimals)} (${plan.supplyAfter} raw)`,
  );
  if (plan.maxSupplyRaw !== null) {
    log(`Max supply:       ${plan.maxSupplyUi} (${plan.maxSupplyRaw} raw)`);
  }
  log(`Transaction index:${plan.transactionIndex} (next free)`);
  log(`Proposal PDA:     ${plan.proposalPda}`);
  log(`Threshold:        ${plan.threshold}`);
  log('');
}

function printProposalState(proposalState) {
  log('On-chain proposal');
  log('-----------------');
  log(`Transaction index:${proposalState.transactionIndex}`);
  log(`Proposal PDA:     ${proposalState.proposalPda}`);
  log(`Status:           ${proposalState.status}`);
  log(
    `Approvals:        ${proposalState.approvals.length}/${proposalState.threshold}`,
  );
  for (const approval of proposalState.approvals) {
    log(`  approved:       ${approval}`);
  }
  log(`Vault:            ${proposalState.vaultPda}`);
  log(`Mint:             ${proposalState.mint}`);
  log(`Decimals:         ${proposalState.decimals}`);
  log(
    `Destination ATA:  ${proposalState.destination} (${proposalState.destinationExists ? 'exists' : 'missing'})`,
  );
  if (proposalState.destinationOwner) {
    log(`Destination owner:${proposalState.destinationOwner}`);
  }
  log(
    `Amount:           ${formatRawAmount(proposalState.mintTo.amount, proposalState.decimals)} (${proposalState.mintTo.amount} raw)`,
  );
  log(
    `Current supply:   ${formatRawAmount(proposalState.supplyBefore, proposalState.decimals)} (${proposalState.supplyBefore} raw)`,
  );
  log(`Mint authority:   ${proposalState.mintAuthority}`);
  log('');
}

function printAuditAndExplorer(cluster, auditPath, signature) {
  if (signature) {
    log(`Transaction:      ${signature}`);
    const explorer = explorerTxUrl(cluster, signature);
    if (explorer) {
      log(`Explorer:         ${explorer}`);
    }
  }
  if (auditPath) {
    log(`Audit log:        ${auditPath}`);
  } else {
    log('WARNING: no audit log was written; record the signatures manually.');
  }
  log('');
}

async function runStatus({ options, connection, network }) {
  const multisig = await readMultisigAccount(connection, options.multisig);
  const vault = assertVaultPda({
    multisigPda: options.multisig,
    vaultPda: options.vault,
    vaultIndex: options.vaultIndex,
  });
  const nextIndex = BigInt(multisig.transactionIndex) + 1n;

  log('Multisig');
  log('--------');
  log(`Address:          ${options.multisig}`);
  log(`Threshold:        ${Number(multisig.threshold)}`);
  log(`Members:          ${multisig.members.length}`);
  for (const member of multisig.members) {
    log(`  ${member.key.toBase58()}`);
  }
  log(`Current index:    ${BigInt(multisig.transactionIndex)}`);
  log(`Next index:       ${nextIndex}`);
  log(`Vault:            ${vault.toBase58()}`);
  log('');

  if (options.mint) {
    const mintInfo = await readMintInfo(connection, options.mint);
    const vaultAta = deriveAssociatedTokenAddress({
      mint: options.mint,
      owner: vault.toBase58(),
    });
    const vaultAccount = await readTokenAccountOrNull(
      connection,
      vaultAta.toBase58(),
    );
    log('Mint');
    log('----');
    log(`Address:          ${options.mint}`);
    log(`Decimals:         ${mintInfo.decimals}`);
    log(
      `Supply:           ${formatRawAmount(mintInfo.supply, mintInfo.decimals)} (${mintInfo.supply} raw)`,
    );
    log(`Mint authority:   ${mintInfo.mintAuthority?.toBase58() ?? 'revoked'}`);
    log(
      `Freeze authority: ${mintInfo.freezeAuthority?.toBase58() ?? 'revoked'}`,
    );
    log(`Vault ATA:        ${vaultAta.toBase58()}`);
    log(
      `Vault balance:    ${vaultAccount ? formatRawAmount(vaultAccount.amount, mintInfo.decimals) : '0'} (${vaultAccount?.amount ?? 0n} raw)`,
    );
    log('');

    if (options.to) {
      const destination = deriveAssociatedTokenAddress({
        mint: options.mint,
        owner: options.to,
      });
      const destinationAccount = await readTokenAccountOrNull(
        connection,
        destination.toBase58(),
      );
      log('Recipient');
      log('---------');
      log(`Wallet:           ${options.to}`);
      log(
        `Destination ATA:  ${destination.toBase58()} (${destinationAccount ? 'exists' : 'missing'})`,
      );
      if (destinationAccount) {
        log(
          `Balance:          ${formatRawAmount(destinationAccount.amount, mintInfo.decimals)} (${destinationAccount.amount} raw)`,
        );
      }
      log('');
    }
  }

  if (options.transactionIndex !== null) {
    const proposalState = await readSquadsProposal({
      connection,
      multisigPda: options.multisig,
      transactionIndex: options.transactionIndex,
      vaultIndex: options.vaultIndex,
      vaultPda: options.vault,
    });
    printProposalState(proposalState);
  }

  log(`Network:          ${network.actualCluster}`);
}

async function runPropose({ options, connection, network }) {
  if (options.keypairs.length !== 1) {
    throw new Error('propose requires exactly one member --keypair');
  }
  const member = options.keypairs[0].keypair;
  const payer = options.payer.keypair;
  const plan = await readSquadsMintPlan({
    connection,
    multisigPda: options.multisig,
    vaultIndex: options.vaultIndex,
    vaultPda: options.vault,
    mint: options.mint,
    recipient: options.to,
    amount: options.amount,
    maxSupply: options.maxSupply,
    member: member.publicKey,
  });
  printMintPlan(plan);

  if (!options.confirm) {
    log('Read-only preflight complete. No account was created and no');
    log('transaction was sent. Re-run with --confirm to propose.');
    if (network.isMainnet) {
      log('Mainnet sends also require I_MEAN_MAINNET=yes.');
    }
    return;
  }

  const balance = await connection.getBalance(payer.publicKey, 'confirmed');
  log(`Payer:            ${payer.publicKey.toBase58()}`);
  log(`Payer balance:    ${formatSol(balance)} SOL`);
  log('');

  const result = await proposeSquadsMint({
    connection,
    plan,
    member,
    payer,
    createAta: options.createAta,
    memo: options.memo,
    cluster: network.actualCluster,
    rpcUrl: options.rpcUrl,
    auditDir: options.auditDir,
    logger: auditLogger,
  });

  log('Proposal created');
  log('================');
  log(`Transaction index:${plan.transactionIndex}`);
  log(`Proposal PDA:     ${plan.proposalPda}`);
  log(`Status:           ${result.proposalStatus}`);
  printAuditAndExplorer(network.actualCluster, result.auditPath, result.signature);
  log('Next: collect approvals, then execute:');
  log(
    `  npm run squads:mint -- approve --multisig ${plan.multisigPda} --transaction-index ${plan.transactionIndex} --keypair <member.json> --confirm`,
  );
}

async function runApprove({ options, connection, network }) {
  const proposalState = await readSquadsProposal({
    connection,
    multisigPda: options.multisig,
    transactionIndex: options.transactionIndex,
    vaultIndex: options.vaultIndex,
    vaultPda: options.vault,
  });
  printProposalState(proposalState);

  const signers = options.keypairs.map((entry) => entry.keypair);
  const result = await approveSquadsMint({
    connection,
    proposalState,
    signers,
    payer: options.payer.keypair,
    memo: options.memo,
    cluster: network.actualCluster,
    rpcUrl: options.rpcUrl,
    auditDir: options.auditDir,
    logger: auditLogger,
  });

  log('Approval recorded');
  log('=================');
  log(`Status:           ${result.proposalStatus}`);
  log(`Approvals:        ${result.approvals.length}/${proposalState.threshold}`);
  for (const approval of result.approvals) {
    log(`  ${approval}`);
  }
  printAuditAndExplorer(network.actualCluster, result.auditPath, result.signature);
  if (result.proposalStatus === 'Approved') {
    log('Threshold reached. Execute with:');
    log(
      `  npm run squads:mint -- execute --multisig ${proposalState.multisigPda} --transaction-index ${proposalState.transactionIndex} --keypair <member.json> --confirm`,
    );
  }
}

async function runExecute({ options, connection, network }) {
  const proposalState = await readSquadsProposal({
    connection,
    multisigPda: options.multisig,
    transactionIndex: options.transactionIndex,
    vaultIndex: options.vaultIndex,
    vaultPda: options.vault,
  });
  printProposalState(proposalState);

  if (options.keypairs.length !== 1) {
    throw new Error('execute requires exactly one member --keypair');
  }
  const member = options.keypairs[0].keypair;
  const result = await executeSquadsMint({
    connection,
    proposalState,
    member,
    payer: options.payer.keypair,
    cluster: network.actualCluster,
    rpcUrl: options.rpcUrl,
    auditDir: options.auditDir,
    logger: auditLogger,
  });

  log('Proposal executed');
  log('=================');
  log(`Mint:             ${proposalState.mint}`);
  log(`Recipient ATA:    ${proposalState.destination}`);
  log(
    `Amount:           ${formatRawAmount(proposalState.mintTo.amount, result.decimals)} (${proposalState.mintTo.amount} raw)`,
  );
  log(
    `Supply before:    ${formatRawAmount(result.supplyBefore, result.decimals)} (${result.supplyBefore} raw)`,
  );
  log(
    `Supply after:     ${formatRawAmount(result.supplyAfter, result.decimals)} (${result.supplyAfter} raw)`,
  );
  log(
    `Supply delta:     ${formatRawAmount(result.supplyAfter - result.supplyBefore, result.decimals)} (${result.supplyAfter - result.supplyBefore} raw)`,
  );
  log(
    `Destination:      ${formatRawAmount(result.destinationBefore, result.decimals)} -> ${formatRawAmount(result.destinationAfter, result.decimals)}`,
  );
  log(`Mint authority:   ${proposalState.vaultPda} (unchanged)`);
  printAuditAndExplorer(network.actualCluster, result.auditPath, result.signature);
  log('Next: verify the new supply with a second RPC or explorer before');
  log('publishing an inflation announcement.');
}

async function main() {
  const options = resolveSquadsMintOptions();
  if (options.help) {
    printHelp();
    return;
  }
  if (options.version) {
    log(PACKAGE.version);
    return;
  }

  const connection = new Connection(options.rpcUrl, {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
  });
  const genesisHash = await retryRpc(() => getGenesisHash(connection), {
    label: 'read genesis hash',
  });
  const networkResult = assertExpectedNetwork({
    expectedCluster: options.cluster,
    genesisHash,
    rpcUrl: options.rpcUrl,
  });
  const network = { ...networkResult, genesisHash };
  if (options.confirm && network.isMainnet) {
    assertMainnetConfirmation({
      genesisHash,
      iMeanMainnet: process.env.I_MEAN_MAINNET,
    });
  }

  printHeader(options, network);

  if (options.action === 'status') {
    await runStatus({ options, connection, network });
    return;
  }
  if (options.action === 'propose') {
    await runPropose({ options, connection, network });
    return;
  }
  if (options.action === 'approve') {
    await runApprove({ options, connection, network });
    return;
  }
  if (options.action === 'execute') {
    await runExecute({ options, connection, network });
    return;
  }
  throw new Error(`unsupported action: ${options.action}`);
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

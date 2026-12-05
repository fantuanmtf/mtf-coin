import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  PROGRAM_ID as SQUADS_PROGRAM_ID,
  accounts,
  getProposalPda,
  getTransactionPda,
  getVaultPda,
  instructions as squadsInstructions,
} from '@sqds/multisig';
import {
  TOKEN_PROGRAM_ID,
  TokenAccountNotFoundError,
  TokenInvalidAccountOwnerError,
  createAssociatedTokenAccountInstruction,
  createMintToInstruction,
  getAccount,
  getMint,
} from '@solana/spl-token';
import {
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
} from '@solana/web3.js';

import {
  CLUSTERS,
  checkKeypairPermissions,
  expandHome,
  loadKeypair,
} from './config.js';
import {
  U64_MAX,
  assertWithinMaxSupply,
  formatRawAmount,
  parseUiAmount,
  redactErrorText,
} from './mint-more.js';
import { assertRpcTransportSecurity } from './network.js';
import { redactRpcUrl } from './state.js';
import { deriveAssociatedTokenAddress } from './token-accounts.js';

export const SQUADS_MINT_AUDIT_SCHEMA_VERSION = 1;
export const SQUADS_MINT_ACTIONS = Object.freeze([
  'status',
  'propose',
  'approve',
  'execute',
]);
export const MIN_PROPOSE_LAMPORTS = 20_000_000n;
export const MIN_FEE_LAMPORTS = 1_000_000n;
export const MINT_TO_INSTRUCTION = 7;
export const DEFAULT_POLL_ATTEMPTS = 120;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retryRpc(
  operation,
  { attempts = 6, baseDelayMs = 500, label = 'RPC request' } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) {
        await sleep(baseDelayMs * (attempt + 1));
      }
    }
  }
  throw new Error(
    `${label} failed after ${attempts} attempts: ${lastError?.message ?? lastError}`,
  );
}

function parsePublicKey(value, field) {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${field} is not a valid Solana public key: ${value}`);
  }
}

function addressOf(value) {
  if (value === null || value === undefined) return null;
  return value.toBase58?.() ?? String(value);
}

function parseInteger(value, field, { min = 0 } = {}) {
  if (value === null || value === undefined || value === '') {
    throw new Error(`${field} must be an integer`);
  }
  let parsed;
  try {
    parsed = BigInt(value);
  } catch {
    throw new Error(`${field} must be an integer`);
  }
  if (parsed < BigInt(min)) {
    throw new Error(`${field} must be at least ${min}`);
  }
  return parsed;
}

function setCluster(args, cluster) {
  if (args.cluster && args.cluster !== cluster) {
    throw new Error(`conflicting cluster flags: ${args.cluster} and ${cluster}`);
  }
  args.cluster = cluster;
}

export function parseSquadsMintArgs(argv = process.argv) {
  const args = {
    action: null,
    multisig: null,
    vault: null,
    vaultIndex: 0,
    mint: null,
    to: null,
    amount: null,
    maxSupply: null,
    keypairs: [],
    payer: null,
    rpc: null,
    cluster: null,
    transactionIndex: null,
    memo: null,
    createAta: true,
    confirm: false,
    auditDir: null,
    help: false,
    version: false,
  };

  const readValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`${flag} requires a value`);
    }
    return value;
  };

  let index = 2;
  if (argv[index] && !argv[index].startsWith('-')) {
    args.action = argv[index];
    index += 1;
  }

  for (; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--multisig':
        args.multisig = readValue(index, '--multisig');
        index += 1;
        break;
      case '--vault':
        args.vault = readValue(index, '--vault');
        index += 1;
        break;
      case '--vault-index': {
        const parsed = Number(
          parseInteger(readValue(index, '--vault-index'), '--vault-index'),
        );
        if (parsed > 255) {
          throw new Error('--vault-index must be between 0 and 255');
        }
        args.vaultIndex = parsed;
        index += 1;
        break;
      }
      case '--mint':
        args.mint = readValue(index, '--mint');
        index += 1;
        break;
      case '--to':
        args.to = readValue(index, '--to');
        index += 1;
        break;
      case '--amount':
        args.amount = readValue(index, '--amount');
        index += 1;
        break;
      case '--max-supply':
        args.maxSupply = readValue(index, '--max-supply');
        index += 1;
        break;
      case '--keypair':
        args.keypairs.push(readValue(index, '--keypair'));
        index += 1;
        break;
      case '--payer':
        args.payer = readValue(index, '--payer');
        index += 1;
        break;
      case '--rpc':
        args.rpc = readValue(index, '--rpc');
        index += 1;
        break;
      case '--transaction-index':
        args.transactionIndex = parseInteger(
          readValue(index, '--transaction-index'),
          '--transaction-index',
          { min: 1 },
        );
        index += 1;
        break;
      case '--memo':
        args.memo = readValue(index, '--memo');
        index += 1;
        break;
      case '--no-create-ata':
        args.createAta = false;
        break;
      case '--audit-dir':
        args.auditDir = readValue(index, '--audit-dir');
        index += 1;
        break;
      case '--confirm':
        args.confirm = true;
        break;
      case '--devnet':
        setCluster(args, 'devnet');
        break;
      case '--mainnet':
        setCluster(args, 'mainnet-beta');
        break;
      case '--testnet':
        setCluster(args, 'testnet');
        break;
      case '--local':
        setCluster(args, 'local');
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--version':
      case '-v':
        args.version = true;
        break;
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }

  if (args.help || args.version) {
    return args;
  }
  if (!args.action) {
    throw new Error(
      `a command is required; expected one of ${SQUADS_MINT_ACTIONS.join(', ')}`,
    );
  }
  if (!SQUADS_MINT_ACTIONS.includes(args.action)) {
    throw new Error(
      `unknown command: ${args.action}; expected one of ${SQUADS_MINT_ACTIONS.join(', ')}`,
    );
  }
  if (!args.multisig) {
    throw new Error('--multisig <pda> is required');
  }
  args.multisig = parsePublicKey(args.multisig, 'multisig').toBase58();
  if (args.vault) {
    args.vault = parsePublicKey(args.vault, 'vault').toBase58();
  }
  if (!Number.isInteger(args.vaultIndex) || args.vaultIndex < 0) {
    throw new Error('--vault-index must be a non-negative integer');
  }

  if (args.action === 'propose') {
    if (!args.mint) throw new Error('--mint <pubkey> is required for propose');
    if (!args.to) throw new Error('--to <pubkey> is required for propose');
    if (!args.amount) throw new Error('--amount <uiAmount> is required for propose');
    args.mint = parsePublicKey(args.mint, 'mint').toBase58();
    args.to = parsePublicKey(args.to, 'recipient').toBase58();
    if (args.keypairs.length !== 1) {
      throw new Error('propose requires exactly one --keypair (multisig member)');
    }
  }

  if (args.action === 'approve') {
    if (args.transactionIndex === null) {
      throw new Error('--transaction-index <n> is required for approve');
    }
    if (args.keypairs.length < 1) {
      throw new Error('approve requires at least one --keypair (multisig member)');
    }
    if (!args.confirm) {
      throw new Error('approve changes on-chain state; pass --confirm');
    }
  }

  if (args.action === 'execute') {
    if (args.transactionIndex === null) {
      throw new Error('--transaction-index <n> is required for execute');
    }
    if (args.keypairs.length !== 1) {
      throw new Error('execute requires exactly one --keypair (multisig member)');
    }
    if (!args.confirm) {
      throw new Error('execute changes on-chain state; pass --confirm');
    }
  }

  if (args.action === 'status') {
    if (args.keypairs.length > 0) {
      throw new Error('status is read-only and does not accept --keypair');
    }
    if (args.to && !args.mint) {
      throw new Error('status --to requires --mint');
    }
    if (args.payer || args.memo) {
      throw new Error('status is read-only and does not accept --payer or --memo');
    }
  }

  if (args.action !== 'propose') {
    for (const flag of ['--amount', '--max-supply', '--no-create-ata']) {
      if (
        (flag === '--amount' && args.amount) ||
        (flag === '--max-supply' && args.maxSupply) ||
        (flag === '--no-create-ata' && !args.createAta)
      ) {
        throw new Error(`${flag} is only valid for propose`);
      }
    }
  }

  return args;
}

export function resolveSquadsMintOptions({
  argv = process.argv,
  env = process.env,
  cwd = process.cwd(),
  fsImpl = fs,
} = {}) {
  const args = parseSquadsMintArgs(argv);
  if (args.help || args.version) {
    return args;
  }

  const cluster = args.cluster || env.CLUSTER || 'devnet';
  if (!Object.hasOwn(CLUSTERS, cluster)) {
    throw new Error(
      `unsupported cluster: ${cluster}; expected one of ${Object.keys(CLUSTERS).join(', ')}`,
    );
  }
  const rpcUrl = args.rpc || env.RPC_URL || CLUSTERS[cluster];
  assertRpcTransportSecurity(rpcUrl);

  const send = args.action !== 'status' && args.confirm;
  if (send && cluster === 'mainnet-beta' && env.I_MEAN_MAINNET !== 'yes') {
    throw new Error(
      'mainnet transaction blocked: set I_MEAN_MAINNET=yes after verifying the multisig, mint, amount, and recipient',
    );
  }

  const warnings = [];
  const keypairs = [];
  for (const rawPath of args.keypairs) {
    const keypairPath = path.resolve(cwd, expandHome(rawPath));
    const keypair = loadKeypair(keypairPath, { fsImpl });
    const permissionWarning = checkKeypairPermissions(keypairPath, {
      strict: send,
      fsImpl,
    });
    if (permissionWarning) {
      warnings.push(permissionWarning);
    }
    keypairs.push({ path: keypairPath, keypair });
  }

  let payer = null;
  if (args.payer) {
    const payerPath = path.resolve(cwd, expandHome(args.payer));
    const payerKeypair = loadKeypair(payerPath, { fsImpl });
    const permissionWarning = checkKeypairPermissions(payerPath, {
      strict: send,
      fsImpl,
    });
    if (permissionWarning) {
      warnings.push(permissionWarning);
    }
    payer = { path: payerPath, keypair: payerKeypair };
  } else if (keypairs.length > 0) {
    payer = keypairs[0];
  }

  return {
    help: false,
    version: false,
    args,
    action: args.action,
    cluster,
    rpcUrl,
    multisig: args.multisig,
    vault: args.vault,
    vaultIndex: args.vaultIndex,
    mint: args.mint,
    to: args.to,
    amount: args.amount,
    maxSupply: args.maxSupply,
    keypairs,
    payer,
    transactionIndex: args.transactionIndex,
    memo: args.memo,
    createAta: args.createAta,
    confirm: args.confirm,
    auditDir: path.resolve(cwd, args.auditDir || 'logs'),
    warnings,
  };
}

export function assertSquadsMember({ member, members, field = 'signer' }) {
  const address = addressOf(member?.publicKey ?? member);
  if (!address) {
    throw new Error(`${field} is required`);
  }
  const keys = members.map((entry) => addressOf(entry.key ?? entry));
  if (!keys.includes(address)) {
    throw new Error(`${field} ${address} is not a member of the multisig`);
  }
  return address;
}

export function assertVaultPda({ multisigPda, vaultPda = null, vaultIndex = 0 }) {
  const multisigKey = parsePublicKey(multisigPda, 'multisig');
  const [derived] = getVaultPda({ multisigPda: multisigKey, index: vaultIndex });
  if (vaultPda && derived.toBase58() !== addressOf(vaultPda)) {
    throw new Error(
      `vault mismatch: --vault ${vaultPda} does not match derived vault ${derived.toBase58()} for index ${vaultIndex}`,
    );
  }
  return derived;
}

export function assertMintAuthorityVault({
  mintInfo,
  vaultPda,
  expectedDecimals = null,
}) {
  if (!mintInfo) {
    throw new Error('mint account was not found on chain');
  }
  const authority = addressOf(mintInfo.mintAuthority);
  const expectedVault = addressOf(vaultPda);
  if (authority !== expectedVault) {
    throw new Error(
      `mint authority is ${authority ?? 'revoked'}, expected Squads vault ${expectedVault}`,
    );
  }
  if (expectedDecimals !== null && expectedDecimals !== undefined) {
    if (Number(expectedDecimals) !== mintInfo.decimals) {
      throw new Error(
        `mint decimals mismatch: expected ${expectedDecimals}, on-chain ${mintInfo.decimals}`,
      );
    }
  }
  return mintInfo.decimals;
}

export function buildSquadsMintPlan({
  multisigPda,
  multisigInfo,
  vaultIndex = 0,
  vaultPda = null,
  mint,
  mintInfo,
  recipient,
  amount,
  expectedDecimals = null,
  maxSupply = null,
  destinationAccount = null,
  member,
  transactionIndex = null,
}) {
  if (!multisigInfo) {
    throw new Error('multisig account data is required');
  }
  const multisigKey = parsePublicKey(multisigPda, 'multisig');
  const mintAddress = parsePublicKey(mint, 'mint').toBase58();
  const recipientAddress = parsePublicKey(recipient, 'recipient').toBase58();
  const memberAddress = assertSquadsMember({
    member,
    members: multisigInfo.members,
    field: 'member',
  });

  const vault = assertVaultPda({
    multisigPda: multisigKey,
    vaultPda,
    vaultIndex,
  });
  const decimals = assertMintAuthorityVault({
    mintInfo,
    vaultPda: vault,
    expectedDecimals,
  });

  const rawAmount = parseUiAmount(amount, { decimals, field: 'amount' });
  const maxSupplyRaw =
    maxSupply === null || maxSupply === undefined
      ? null
      : parseUiAmount(maxSupply, {
          decimals,
          field: 'max supply',
          allowZero: true,
        });
  const supplyBefore = BigInt(mintInfo.supply);
  const supplyAfter = assertWithinMaxSupply({
    supply: supplyBefore,
    rawAmount,
    maxSupplyRaw,
  });

  const destination = deriveAssociatedTokenAddress({
    mint: mintAddress,
    owner: recipientAddress,
  });
  if (destinationAccount) {
    if (destinationAccount.mint !== mintAddress) {
      throw new Error(
        `destination token account ${destination.toBase58()} belongs to mint ${destinationAccount.mint}, expected ${mintAddress}`,
      );
    }
    if (destinationAccount.owner !== recipientAddress) {
      throw new Error(
        `destination token account ${destination.toBase58()} is owned by ${destinationAccount.owner}, expected ${recipientAddress}`,
      );
    }
  }
  const destinationBefore = destinationAccount
    ? BigInt(destinationAccount.amount)
    : 0n;
  if (destinationBefore + rawAmount > U64_MAX) {
    throw new Error(
      `destination balance would overflow u64: ${destinationBefore} + ${rawAmount}`,
    );
  }

  const nextIndex =
    transactionIndex === null
      ? BigInt(multisigInfo.transactionIndex) + 1n
      : parseInteger(transactionIndex, 'transaction index', { min: 1 });
  const [proposalPda] = getProposalPda({
    multisigPda: multisigKey,
    transactionIndex: nextIndex,
  });
  const [transactionPda] = getTransactionPda({
    multisigPda: multisigKey,
    index: nextIndex,
  });
  const vaultAta = deriveAssociatedTokenAddress({
    mint: mintAddress,
    owner: vault.toBase58(),
  });

  return {
    multisigPda: multisigKey.toBase58(),
    vaultPda: vault.toBase58(),
    vaultIndex,
    vaultAta: vaultAta.toBase58(),
    mint: mintAddress,
    decimals,
    recipient: recipientAddress,
    destination: destination.toBase58(),
    destinationExists: Boolean(destinationAccount),
    destinationBefore,
    amountUi: formatRawAmount(rawAmount, decimals),
    rawAmount,
    maxSupplyUi:
      maxSupplyRaw === null ? null : formatRawAmount(maxSupplyRaw, decimals),
    maxSupplyRaw,
    supplyBefore,
    supplyAfter,
    transactionIndex: nextIndex,
    proposalPda: proposalPda.toBase58(),
    transactionPda: transactionPda.toBase58(),
    member: memberAddress,
    threshold: Number(multisigInfo.threshold),
    members: multisigInfo.members.map((entry) =>
      addressOf(entry.key ?? entry),
    ),
  };
}

function normalizeInstruction(instruction) {
  if (instruction instanceof TransactionInstruction) {
    return instruction;
  }
  return new TransactionInstruction({
    programId: parsePublicKey(instruction.programId, 'instruction programId'),
    keys: instruction.keys.map((key) => ({
      pubkey: parsePublicKey(key.pubkey, 'instruction account'),
      isSigner: Boolean(key.isSigner),
      isWritable: Boolean(key.isWritable),
    })),
    data: Buffer.from(instruction.data),
  });
}

export function buildMintTransactionMessage({
  mint,
  destination,
  vaultPda,
  amount,
  recentBlockhash,
}) {
  const instruction = normalizeInstruction(
    createMintToInstruction(
      parsePublicKey(mint, 'mint'),
      parsePublicKey(destination, 'destination'),
      parsePublicKey(vaultPda, 'vault'),
      BigInt(amount),
    ),
  );
  return new TransactionMessage({
    payerKey: parsePublicKey(vaultPda, 'vault'),
    recentBlockhash,
    instructions: [instruction],
  });
}

export function buildSquadsProposalInstructions({
  plan,
  member,
  payer,
  recentBlockhash,
  memo = null,
}) {
  const memberKey = member?.publicKey ?? member;
  const payerKey = payer?.publicKey ?? payer;
  const message = buildMintTransactionMessage({
    mint: plan.mint,
    destination: plan.destination,
    vaultPda: plan.vaultPda,
    amount: plan.rawAmount,
    recentBlockhash,
  });
  const createVaultTransaction = normalizeInstruction(
    squadsInstructions.vaultTransactionCreate({
      multisigPda: parsePublicKey(plan.multisigPda, 'multisig'),
      transactionIndex: plan.transactionIndex,
      creator: parsePublicKey(memberKey, 'member'),
      rentPayer: parsePublicKey(payerKey, 'payer'),
      vaultIndex: plan.vaultIndex,
      ephemeralSigners: 0,
      transactionMessage: message,
      memo: memo ?? undefined,
    }),
  );
  const createProposal = normalizeInstruction(
    squadsInstructions.proposalCreate({
      multisigPda: parsePublicKey(plan.multisigPda, 'multisig'),
      creator: parsePublicKey(memberKey, 'member'),
      rentPayer: parsePublicKey(payerKey, 'payer'),
      transactionIndex: plan.transactionIndex,
    }),
  );
  return { createVaultTransaction, createProposal, innerMessage: message };
}

export function decodeMintToVaultTransaction({
  vaultTransaction,
  multisigPda,
  vaultPda,
  vaultIndex = 0,
}) {
  if (!vaultTransaction?.message) {
    throw new Error('vault transaction message is required');
  }
  if (vaultTransaction.multisig.toBase58() !== addressOf(multisigPda)) {
    throw new Error(
      `vault transaction belongs to multisig ${vaultTransaction.multisig.toBase58()}, expected ${multisigPda}`,
    );
  }
  if (Number(vaultTransaction.vaultIndex) !== Number(vaultIndex)) {
    throw new Error(
      `vault transaction uses vault index ${vaultTransaction.vaultIndex}, expected ${vaultIndex}`,
    );
  }
  const message = vaultTransaction.message;
  if (message.addressTableLookups?.length > 0) {
    throw new Error('vault transaction uses address lookup tables; refusing to parse');
  }
  if (message.instructions.length !== 1) {
    throw new Error(
      `vault transaction has ${message.instructions.length} instructions; expected exactly one SPL mintTo`,
    );
  }

  const instruction = message.instructions[0];
  const programId = message.accountKeys[instruction.programIdIndex];
  if (!programId?.equals(TOKEN_PROGRAM_ID)) {
    throw new Error(
      `vault transaction instruction targets ${programId?.toBase58() ?? 'unknown'}, expected SPL Token ${TOKEN_PROGRAM_ID.toBase58()}`,
    );
  }
  const data = Uint8Array.from(instruction.data);
  if (data.length !== 9 || data[0] !== MINT_TO_INSTRUCTION) {
    throw new Error(
      `vault transaction instruction is not SPL mintTo (tag ${data[0] ?? 'none'}, length ${data.length})`,
    );
  }
  if (instruction.accountIndexes.length !== 3) {
    throw new Error('vault transaction mintTo has an unexpected account count');
  }

  const accountsForInstruction = Array.from(instruction.accountIndexes).map(
    (index) => message.accountKeys[index],
  );
  const [mint, destination, authority] = accountsForInstruction;
  if (!destination || !mint || !authority) {
    throw new Error('vault transaction mintTo references a missing account');
  }
  if (authority.toBase58() !== addressOf(vaultPda)) {
    throw new Error(
      `vault transaction mint authority is ${authority.toBase58()}, expected vault ${vaultPda}`,
    );
  }
  const amount = Buffer.from(data).readBigUInt64LE(1);

  return {
    mint: mint.toBase58(),
    destination: destination.toBase58(),
    authority: authority.toBase58(),
    amount,
  };
}

export function assertProposalApprovable({ proposal, member, members }) {
  assertSquadsMember({ member, members, field: 'approver' });
  const status = proposalStatusKind(proposal);
  if (status !== 'Active' && status !== 'Approved') {
    throw new Error(`proposal is ${status} and cannot be approved`);
  }
  const memberAddress = addressOf(member?.publicKey ?? member);
  const approved = proposal.approved.map((key) => addressOf(key));
  if (approved.includes(memberAddress)) {
    throw new Error(`member ${memberAddress} already approved this proposal`);
  }
  return status;
}

export function assertProposalExecutable({ proposal }) {
  const status = proposalStatusKind(proposal);
  if (status === 'Executed') {
    throw new Error('proposal has already been executed');
  }
  if (status === 'Cancelled' || status === 'Rejected') {
    throw new Error(`proposal is ${status} and cannot be executed`);
  }
  if (status !== 'Approved') {
    throw new Error(
      `proposal is ${status}, not Approved; collect enough approvals before executing`,
    );
  }
  return status;
}

export function proposalStatusKind(proposal) {
  if (!proposal?.status) {
    return 'Unknown';
  }
  if (typeof proposal.status === 'string') {
    return proposal.status;
  }
  return proposal.status.__kind ?? 'Unknown';
}

export function proposalApprovals(proposal) {
  return (proposal?.approved ?? []).map((key) => addressOf(key));
}

export function assertSufficientLamports({ balance, required, payer, purpose }) {
  const current = BigInt(balance);
  const need = BigInt(required);
  if (current < need) {
    throw new Error(
      `payer ${payer} has ${current} lamports; at least ${need} lamports are required for ${purpose}`,
    );
  }
  return true;
}

export async function readMultisigAccount(connection, multisigPda) {
  const key = parsePublicKey(multisigPda, 'multisig');
  const info = await retryRpc(
    () => connection.getAccountInfo(key, 'confirmed'),
    { label: `read multisig ${key.toBase58()}` },
  );
  if (!info) {
    throw new Error(`multisig account ${key.toBase58()} was not found on chain`);
  }
  if (!info.owner.equals(SQUADS_PROGRAM_ID)) {
    throw new Error(
      `account ${key.toBase58()} is owned by ${info.owner.toBase58()}, expected Squads program ${SQUADS_PROGRAM_ID.toBase58()}`,
    );
  }
  return retryRpc(
    () => accounts.Multisig.fromAccountAddress(connection, key),
    { label: `decode multisig ${key.toBase58()}` },
  );
}

async function assertSquadsOwned(connection, address, label) {
  const key = parsePublicKey(address, label);
  const info = await retryRpc(
    () => connection.getAccountInfo(key, 'confirmed'),
    { label: `read ${label} ${key.toBase58()}` },
  );
  if (!info) {
    throw new Error(`${label} ${key.toBase58()} was not found on chain`);
  }
  if (!info.owner.equals(SQUADS_PROGRAM_ID)) {
    throw new Error(
      `${label} ${key.toBase58()} is owned by ${info.owner.toBase58()}, expected Squads program ${SQUADS_PROGRAM_ID.toBase58()}`,
    );
  }
  return info;
}

export async function readMintInfo(connection, mint) {
  const mintKey = parsePublicKey(mint, 'mint');
  return retryRpc(() => getMint(connection, mintKey, 'confirmed'), {
    label: `read mint ${mintKey.toBase58()}`,
  });
}

export async function readTokenAccountOrNull(connection, tokenAccount) {
  const key = parsePublicKey(tokenAccount, 'token account');
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const info = await getAccount(connection, key, 'confirmed');
      return {
        address: info.address.toBase58(),
        mint: info.mint.toBase58(),
        owner: info.owner.toBase58(),
        amount: info.amount,
      };
    } catch (error) {
      if (
        error instanceof TokenAccountNotFoundError ||
        error instanceof TokenInvalidAccountOwnerError
      ) {
        return null;
      }
      lastError = error;
      if (attempt + 1 < 6) {
        await sleep(500 * (attempt + 1));
      }
    }
  }
  throw new Error(
    `read token account ${key.toBase58()} failed after 6 attempts: ${lastError?.message ?? lastError}`,
  );
}

export async function readSquadsMintPlan({
  connection,
  multisigPda,
  vaultIndex = 0,
  vaultPda = null,
  mint,
  recipient,
  amount,
  expectedDecimals = null,
  maxSupply = null,
  member,
}) {
  const multisigInfo = await readMultisigAccount(connection, multisigPda);
  const mintInfo = await readMintInfo(connection, mint);
  const derivedVault = assertVaultPda({
    multisigPda,
    vaultPda,
    vaultIndex,
  });
  const destination = deriveAssociatedTokenAddress({
    mint,
    owner: recipient,
  });
  const destinationAccount = await readTokenAccountOrNull(
    connection,
    destination.toBase58(),
  );
  const plan = buildSquadsMintPlan({
    multisigPda,
    multisigInfo,
    vaultIndex,
    vaultPda: derivedVault.toBase58(),
    mint,
    mintInfo,
    recipient,
    amount,
    expectedDecimals,
    maxSupply,
    destinationAccount,
    member,
  });
  const vaultAccount = await readTokenAccountOrNull(connection, plan.vaultAta);
  return {
    ...plan,
    mintAuthority: addressOf(mintInfo.mintAuthority),
    freezeAuthority: addressOf(mintInfo.freezeAuthority),
    vaultBalanceBefore: vaultAccount ? BigInt(vaultAccount.amount) : 0n,
    transactionIndexBefore: BigInt(multisigInfo.transactionIndex),
  };
}

export async function readSquadsProposal({
  connection,
  multisigPda,
  transactionIndex,
  vaultIndex = 0,
  vaultPda = null,
}) {
  const multisigKey = parsePublicKey(multisigPda, 'multisig');
  const index = parseInteger(transactionIndex, 'transaction index', { min: 1 });
  const multisigInfo = await readMultisigAccount(connection, multisigKey);
  const vault = assertVaultPda({
    multisigPda: multisigKey,
    vaultPda,
    vaultIndex,
  });
  const [proposalPda] = getProposalPda({
    multisigPda: multisigKey,
    transactionIndex: index,
  });
  const [transactionPda] = getTransactionPda({
    multisigPda: multisigKey,
    index,
  });
  await assertSquadsOwned(connection, proposalPda, 'proposal');
  const proposal = await retryRpc(
    () => accounts.Proposal.fromAccountAddress(connection, proposalPda),
    { label: `read proposal ${proposalPda.toBase58()}` },
  );
  if (proposal.multisig.toBase58() !== multisigKey.toBase58()) {
    throw new Error(
      `proposal ${proposalPda.toBase58()} belongs to multisig ${proposal.multisig.toBase58()}, expected ${multisigKey.toBase58()}`,
    );
  }
  await assertSquadsOwned(connection, transactionPda, 'vault transaction');
  const vaultTransaction = await retryRpc(
    () => accounts.VaultTransaction.fromAccountAddress(connection, transactionPda),
    { label: `read vault transaction ${transactionPda.toBase58()}` },
  );
  if (BigInt(vaultTransaction.index) !== index) {
    throw new Error(
      `vault transaction index is ${vaultTransaction.index}, expected ${index}`,
    );
  }
  const mintTo = decodeMintToVaultTransaction({
    vaultTransaction,
    multisigPda: multisigKey,
    vaultPda: vault,
    vaultIndex,
  });
  const mintInfo = await readMintInfo(connection, mintTo.mint);
  const decimals = assertMintAuthorityVault({
    mintInfo,
    vaultPda: vault,
  });
  const destinationAccount = await readTokenAccountOrNull(
    connection,
    mintTo.destination,
  );
  return {
    multisigPda: multisigKey.toBase58(),
    vaultPda: vault.toBase58(),
    vaultIndex,
    transactionIndex: index,
    proposalPda: proposalPda.toBase58(),
    transactionPda: transactionPda.toBase58(),
    proposal,
    vaultTransaction,
    mintTo,
    mint: mintTo.mint,
    destination: mintTo.destination,
    destinationOwner: destinationAccount?.owner ?? null,
    destinationExists: Boolean(destinationAccount),
    destinationBalance: destinationAccount
      ? BigInt(destinationAccount.amount)
      : 0n,
    decimals,
    supplyBefore: BigInt(mintInfo.supply),
    mintAuthority: addressOf(mintInfo.mintAuthority),
    freezeAuthority: addressOf(mintInfo.freezeAuthority),
    status: proposalStatusKind(proposal),
    approvals: proposalApprovals(proposal),
    threshold: Number(multisigInfo.threshold),
    members: multisigInfo.members.map((entry) =>
      addressOf(entry.key ?? entry),
    ),
    nextTransactionIndex: BigInt(multisigInfo.transactionIndex) + 1n,
  };
}

export async function sendTransaction({
  connection,
  payer,
  instructions,
  signers = [],
  label = 'transaction',
  pollAttempts = DEFAULT_POLL_ATTEMPTS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
}) {
  if (!connection || !payer?.publicKey) {
    throw new Error('connection and a payer Keypair are required');
  }
  if (!Array.isArray(instructions) || instructions.length === 0) {
    throw new Error('at least one instruction is required');
  }

  const transaction = new Transaction();
  transaction.add(...instructions.map(normalizeInstruction));
  transaction.feePayer = payer.publicKey;

  const required = new Map();
  required.set(payer.publicKey.toBase58(), payer);
  for (const signer of signers) {
    required.set(signer.publicKey.toBase58(), signer);
  }
  for (const instruction of transaction.instructions) {
    for (const key of instruction.keys) {
      if (key.isSigner && !required.has(key.pubkey.toBase58())) {
        throw new Error(
          `missing signer ${key.pubkey.toBase58()} required by ${label}`,
        );
      }
    }
  }

  const latest = await retryRpc(
    () => connection.getLatestBlockhash('confirmed'),
    { label: `get latest blockhash for ${label}` },
  );
  transaction.recentBlockhash = latest.blockhash;
  transaction.lastValidBlockHeight = latest.lastValidBlockHeight;
  transaction.sign(...required.values());
  for (const signature of transaction.signatures) {
    if (!signature.signature) {
      throw new Error(
        `missing signature from ${signature.publicKey.toBase58()} for ${label}`,
      );
    }
  }

  const raw = transaction.serialize();
  const signature = await retryRpc(
    () =>
      connection.sendRawTransaction(raw, {
        skipPreflight: false,
        maxRetries: 3,
      }),
    { label: `send ${label}` },
  );

  for (let attempt = 0; attempt < pollAttempts; attempt += 1) {
    const status = await retryRpc(
      () =>
        connection.getSignatureStatuses([signature], {
          searchTransactionHistory: true,
        }),
      { label: `poll ${label}` },
    );
    const value = status?.value?.[0];
    if (value?.err) {
      let logs = [];
      try {
        const transactionInfo = await connection.getTransaction(signature, {
          commitment: 'confirmed',
          maxSupportedTransactionVersion: 0,
        });
        logs = transactionInfo?.meta?.logMessages ?? [];
      } catch {
        // Best-effort diagnostics only.
      }
      throw new Error(
        `${label} failed on chain (${signature}): ${JSON.stringify(value.err)}\n${logs.slice(-10).join('\n')}`,
      );
    }
    if (
      value?.confirmationStatus === 'confirmed' ||
      value?.confirmationStatus === 'finalized'
    ) {
      return signature;
    }

    let blockHeight = null;
    try {
      blockHeight = await retryRpc(
        () => connection.getBlockHeight('confirmed'),
        { label: 'get block height' },
      );
    } catch {
      // Status polling may still succeed; do not fail the send on this.
    }
    if (blockHeight !== null && blockHeight > latest.lastValidBlockHeight) {
      throw new Error(`${label} blockhash expired before confirmation (${signature})`);
    }
    await sleep(pollIntervalMs);
  }

  throw new Error(`${label} was not confirmed after ${pollAttempts} polls (${signature})`);
}

function auditAmount(plan) {
  if (!plan) return null;
  return { ui: plan.amountUi, raw: plan.rawAmount.toString() };
}

export function buildSquadsAuditRecord({
  action,
  cluster,
  rpcUrl,
  multisigPda,
  vaultPda,
  vaultIndex = 0,
  mint = null,
  decimals = null,
  recipient = null,
  destination = null,
  amount = null,
  maxSupply = null,
  supplyBefore = null,
  supplyAfter = null,
  transactionIndex = null,
  proposalPda = null,
  proposalStatus = null,
  approvals = null,
  threshold = null,
  signatures = {},
  status = 'success',
  error = null,
  now = () => new Date(),
}) {
  if (!SQUADS_MINT_ACTIONS.includes(action) || action === 'status') {
    throw new Error(`unsupported audit action: ${action}`);
  }
  if (!multisigPda || !vaultPda) {
    throw new Error('multisigPda and vaultPda are required for the audit record');
  }

  return {
    schemaVersion: SQUADS_MINT_AUDIT_SCHEMA_VERSION,
    tool: 'squads-mint',
    action,
    status,
    createdAt: now().toISOString(),
    cluster,
    rpc: redactRpcUrl(rpcUrl),
    multisig: multisigPda,
    vault: vaultPda,
    vaultIndex,
    mint,
    decimals,
    recipient,
    destination,
    amount,
    maxSupply,
    supply:
      supplyBefore === null
        ? null
        : {
            before: String(supplyBefore),
            after: supplyAfter === null ? null : String(supplyAfter),
            delta:
              supplyAfter === null
                ? null
                : (BigInt(supplyAfter) - BigInt(supplyBefore)).toString(),
          },
    transactionIndex:
      transactionIndex === null ? null : String(transactionIndex),
    proposal: proposalPda,
    proposalStatus,
    approvals,
    threshold,
    signatures,
    error: status === 'success' ? null : error,
  };
}

export function buildPlanAuditRecord({
  action,
  cluster,
  rpcUrl,
  plan,
  result = {},
  status = 'success',
  error = null,
  now = () => new Date(),
}) {
  return buildSquadsAuditRecord({
    action,
    cluster,
    rpcUrl,
    multisigPda: plan.multisigPda,
    vaultPda: plan.vaultPda,
    vaultIndex: plan.vaultIndex,
    mint: plan.mint,
    decimals: plan.decimals,
    recipient: plan.recipient,
    destination: plan.destination,
    amount: auditAmount(plan),
    maxSupply:
      plan.maxSupplyRaw === null
        ? null
        : { ui: plan.maxSupplyUi, raw: plan.maxSupplyRaw.toString() },
    supplyBefore: plan.supplyBefore,
    supplyAfter: result.supplyAfter ?? plan.supplyAfter,
    transactionIndex: plan.transactionIndex,
    proposalPda: plan.proposalPda,
    proposalStatus: result.proposalStatus ?? null,
    approvals: result.approvals ?? null,
    threshold: plan.threshold,
    signatures: result.signatures ?? {},
    status,
    error,
    now,
  });
}

export function buildProposalAuditRecord({
  action,
  cluster,
  rpcUrl,
  proposalState,
  result = {},
  status = 'success',
  error = null,
  now = () => new Date(),
}) {
  return buildSquadsAuditRecord({
    action,
    cluster,
    rpcUrl,
    multisigPda: proposalState.multisigPda,
    vaultPda: proposalState.vaultPda,
    vaultIndex: proposalState.vaultIndex,
    mint: proposalState.mint,
    decimals: proposalState.decimals,
    recipient: proposalState.destinationOwner,
    destination: proposalState.destination,
    amount: {
      ui: formatRawAmount(proposalState.mintTo.amount, proposalState.decimals),
      raw: proposalState.mintTo.amount.toString(),
    },
    supplyBefore: proposalState.supplyBefore,
    supplyAfter: result.supplyAfter ?? null,
    transactionIndex: proposalState.transactionIndex,
    proposalPda: proposalState.proposalPda,
    proposalStatus: result.proposalStatus ?? proposalState.status,
    approvals: result.approvals ?? proposalState.approvals,
    threshold: proposalState.threshold,
    signatures: result.signatures ?? {},
    status,
    error,
    now,
  });
}

export function writeSquadsAuditLog({
  auditDir = 'logs',
  record,
  fsImpl = fs,
  now = () => new Date(),
  randomHex = () => randomBytes(3).toString('hex'),
} = {}) {
  if (!record || typeof record !== 'object') {
    throw new Error('an audit record object is required');
  }

  const resolvedDir = path.resolve(auditDir);
  fsImpl.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  try {
    fsImpl.chmodSync(resolvedDir, 0o700);
  } catch {
    // A filesystem without POSIX modes is still usable.
  }

  const contents = `${JSON.stringify(record, null, 2)}\n`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const iso = now()
      .toISOString()
      .replaceAll(':', '-')
      .replaceAll('.', '-');
    const filePath = path.join(
      resolvedDir,
      `squads-mint-${iso}-${randomHex()}.json`,
    );
    try {
      fsImpl.writeFileSync(filePath, contents, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      return filePath;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
  }

  throw new Error(`unable to create a unique audit log in ${resolvedDir}`);
}

function writeFailureAudit({
  build,
  auditDir,
  logger,
}) {
  try {
    const record = build();
    const auditPath = writeSquadsAuditLog({ auditDir, record });
    logger?.info?.(`Audit log (failed): ${auditPath}`);
  } catch (auditError) {
    logger?.error?.(
      `WARNING: failed to write the failed-action audit log: ${redactErrorText(auditError.message)}`,
    );
  }
}

export async function proposeSquadsMint({
  connection,
  plan,
  member,
  payer,
  createAta = true,
  memo = null,
  cluster,
  rpcUrl,
  auditDir,
  logger = console,
  now,
}) {
  const instructions = [];
  if (!plan.destinationExists) {
    if (!createAta) {
      throw new Error(
        `destination ATA ${plan.destination} is missing and --no-create-ata was set; create it before proposing`,
      );
    }
    instructions.push(
      createAssociatedTokenAccountInstruction(
        payer.publicKey,
        parsePublicKey(plan.destination, 'destination'),
        parsePublicKey(plan.recipient, 'recipient'),
        parsePublicKey(plan.mint, 'mint'),
      ),
    );
  }

  const latest = await retryRpc(
    () => connection.getLatestBlockhash('confirmed'),
    { label: 'get latest blockhash for proposal' },
  );
  const proposalInstructions = buildSquadsProposalInstructions({
    plan,
    member: member.publicKey,
    payer: payer.publicKey,
    recentBlockhash: latest.blockhash,
    memo,
  });
  instructions.push(
    proposalInstructions.createVaultTransaction,
    proposalInstructions.createProposal,
  );

  const balance = await retryRpc(
    () => connection.getBalance(payer.publicKey, 'confirmed'),
    { label: 'read payer balance' },
  );
  assertSufficientLamports({
    balance,
    required: MIN_PROPOSE_LAMPORTS,
    payer: payer.publicKey.toBase58(),
    purpose: 'proposal rent and fees',
  });

  let signature;
  try {
    signature = await sendTransaction({
      connection,
      payer,
      instructions,
      signers: [member],
      label: `propose multisig transaction #${plan.transactionIndex}`,
    });

    const onChain = await readSquadsProposal({
      connection,
      multisigPda: plan.multisigPda,
      transactionIndex: plan.transactionIndex,
      vaultIndex: plan.vaultIndex,
      vaultPda: plan.vaultPda,
    });
    if (
      onChain.mint !== plan.mint ||
      onChain.destination !== plan.destination ||
      onChain.mintTo.amount !== plan.rawAmount
    ) {
      throw new Error(
        `on-chain proposal does not match the prepared plan: mint=${onChain.mint}, destination=${onChain.destination}, amount=${onChain.mintTo.amount}`,
      );
    }

    const result = {
      signature,
      supplyAfter: plan.supplyAfter,
      proposalStatus: onChain.status,
      approvals: onChain.approvals,
      signatures: { propose: signature },
    };
    let auditPath = null;
    try {
      auditPath = writeSquadsAuditLog({
        auditDir,
        record: buildPlanAuditRecord({
          action: 'propose',
          cluster,
          rpcUrl,
          plan,
          result,
          now,
        }),
      });
    } catch (auditError) {
      logger?.error?.(
        `WARNING: failed to write the propose audit log: ${redactErrorText(auditError.message)}`,
      );
    }
    return { ...result, plan, onChain, auditPath };
  } catch (error) {
    writeFailureAudit({
      auditDir,
      logger,
      build: () =>
        buildPlanAuditRecord({
          action: 'propose',
          cluster,
          rpcUrl,
          plan,
          result: { signatures: { propose: signature ?? null } },
          status: 'failed',
          error: redactErrorText(error.message),
          now,
        }),
    });
    throw error;
  }
}

export async function approveSquadsMint({
  connection,
  proposalState,
  signers,
  payer,
  memo = null,
  cluster,
  rpcUrl,
  auditDir,
  logger = console,
  now,
}) {
  if (!Array.isArray(signers) || signers.length === 0) {
    throw new Error('at least one member signer is required');
  }
  for (const signer of signers) {
    assertProposalApprovable({
      proposal: proposalState.proposal,
      member: signer.publicKey,
      members: proposalState.members,
    });
  }

  const approveInstructions = signers.map((signer) =>
    normalizeInstruction(
      squadsInstructions.proposalApprove({
        multisigPda: parsePublicKey(proposalState.multisigPda, 'multisig'),
        transactionIndex: proposalState.transactionIndex,
        member: signer.publicKey,
        memo: memo ?? undefined,
      }),
    ),
  );

  const balance = await retryRpc(
    () => connection.getBalance(payer.publicKey, 'confirmed'),
    { label: 'read payer balance' },
  );
  assertSufficientLamports({
    balance,
    required: MIN_FEE_LAMPORTS,
    payer: payer.publicKey.toBase58(),
    purpose: 'approval fees',
  });

  let signature;
  try {
    signature = await sendTransaction({
      connection,
      payer,
      instructions: approveInstructions,
      signers,
      label: `approve multisig transaction #${proposalState.transactionIndex}`,
    });
    const proposal = await retryRpc(
      () =>
        accounts.Proposal.fromAccountAddress(
          connection,
          parsePublicKey(proposalState.proposalPda, 'proposal'),
        ),
      { label: 'reload proposal after approval' },
    );
    const result = {
      signature,
      proposalStatus: proposalStatusKind(proposal),
      approvals: proposalApprovals(proposal),
      signatures: { approve: signature },
    };
    let auditPath = null;
    try {
      auditPath = writeSquadsAuditLog({
        auditDir,
        record: buildProposalAuditRecord({
          action: 'approve',
          cluster,
          rpcUrl,
          proposalState,
          result,
          now,
        }),
      });
    } catch (auditError) {
      logger?.error?.(
        `WARNING: failed to write the approve audit log: ${redactErrorText(auditError.message)}`,
      );
    }
    return { ...result, proposal, auditPath };
  } catch (error) {
    writeFailureAudit({
      auditDir,
      logger,
      build: () =>
        buildProposalAuditRecord({
          action: 'approve',
          cluster,
          rpcUrl,
          proposalState,
          result: { signatures: { approve: signature ?? null } },
          status: 'failed',
          error: redactErrorText(error.message),
          now,
        }),
    });
    throw error;
  }
}

export async function executeSquadsMint({
  connection,
  proposalState,
  member,
  payer,
  cluster,
  rpcUrl,
  auditDir,
  logger = console,
  now,
}) {
  assertProposalExecutable({ proposal: proposalState.proposal });
  assertSquadsMember({
    member: member.publicKey,
    members: proposalState.members,
    field: 'executor',
  });
  if (!proposalState.destinationExists) {
    throw new Error(
      `destination token account ${proposalState.destination} is missing; create it before executing`,
    );
  }

  const supplyBefore = (
    await readMintInfo(connection, proposalState.mint)
  ).supply;
  if (BigInt(supplyBefore) !== BigInt(proposalState.supplyBefore)) {
    throw new Error(
      `supply changed after proposal review: expected ${proposalState.supplyBefore}, now ${supplyBefore}`,
    );
  }
  const expectedSupply =
    BigInt(supplyBefore) + BigInt(proposalState.mintTo.amount);
  if (expectedSupply > U64_MAX) {
    throw new Error(`mintTo would overflow u64 supply: ${expectedSupply}`);
  }

  const balance = await retryRpc(
    () => connection.getBalance(payer.publicKey, 'confirmed'),
    { label: 'read payer balance' },
  );
  assertSufficientLamports({
    balance,
    required: MIN_FEE_LAMPORTS,
    payer: payer.publicKey.toBase58(),
    purpose: 'execution fees',
  });

  let signature;
  try {
    const { instruction, lookupTableAccounts } =
      await squadsInstructions.vaultTransactionExecute({
        connection,
        multisigPda: parsePublicKey(proposalState.multisigPda, 'multisig'),
        transactionIndex: proposalState.transactionIndex,
        member: member.publicKey,
      });
    if (lookupTableAccounts.length > 0) {
      throw new Error(
        'vault transaction execute returned address lookup tables; refusing to send',
      );
    }
    signature = await sendTransaction({
      connection,
      payer,
      instructions: [instruction],
      signers: [member],
      label: `execute multisig transaction #${proposalState.transactionIndex}`,
    });

    const afterMint = await readMintInfo(connection, proposalState.mint);
    const afterDestination = await readTokenAccountOrNull(
      connection,
      proposalState.destination,
    );
    if (!afterDestination) {
      throw new Error(
        `destination token account ${proposalState.destination} disappeared after execution`,
      );
    }
    const supplyAfter = BigInt(afterMint.supply);
    if (supplyAfter !== expectedSupply) {
      throw new Error(
        `supply verification failed: expected ${expectedSupply}, got ${supplyAfter}`,
      );
    }
    const expectedDestination =
      BigInt(proposalState.destinationBalance) +
      BigInt(proposalState.mintTo.amount);
    if (BigInt(afterDestination.amount) !== expectedDestination) {
      throw new Error(
        `destination verification failed: expected ${expectedDestination}, got ${afterDestination.amount}`,
      );
    }
    assertMintAuthorityVault({
      mintInfo: afterMint,
      vaultPda: proposalState.vaultPda,
      expectedDecimals: proposalState.decimals,
    });

    const result = {
      signature,
      proposalStatus: 'Executed',
      approvals: proposalState.approvals,
      supplyAfter,
      signatures: { execute: signature },
    };
    let auditPath = null;
    try {
      auditPath = writeSquadsAuditLog({
        auditDir,
        record: buildProposalAuditRecord({
          action: 'execute',
          cluster,
          rpcUrl,
          proposalState,
          result,
          now,
        }),
      });
    } catch (auditError) {
      logger?.error?.(
        `WARNING: failed to write the execute audit log: ${redactErrorText(auditError.message)}`,
      );
    }
    return {
      ...result,
      supplyBefore: BigInt(supplyBefore),
      destinationBefore: BigInt(proposalState.destinationBalance),
      destinationAfter: BigInt(afterDestination.amount),
      decimals: afterMint.decimals,
      auditPath,
    };
  } catch (error) {
    writeFailureAudit({
      auditDir,
      logger,
      build: () =>
        buildProposalAuditRecord({
          action: 'execute',
          cluster,
          rpcUrl,
          proposalState,
          result: { signatures: { execute: signature ?? null } },
          status: 'failed',
          error: redactErrorText(error.message),
          now,
        }),
    });
    throw error;
  }
}

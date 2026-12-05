import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';

import {
  CLUSTERS,
  checkKeypairPermissions,
  expandHome,
  loadKeypair,
} from './config.js';
import { assertRpcTransportSecurity } from './network.js';
import { STATE_SCHEMA_VERSION, redactRpcUrl } from './state.js';

export const U64_MAX = (1n << 64n) - 1n;
export const MINT_MORE_AUDIT_SCHEMA_VERSION = 1;

function parsePublicKey(value, field) {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${field} is not a valid Solana public key: ${value}`);
  }
}

function parseDecimals(value, field = 'decimals') {
  if (value === undefined || value === null) {
    throw new Error(`${field} must be an integer between 0 and 255`);
  }
  const parsed =
    typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 255) {
    throw new Error(`${field} must be an integer between 0 and 255`);
  }
  return parsed;
}

function asU64(value, field) {
  let parsed;
  try {
    parsed = BigInt(value);
  } catch {
    throw new Error(`${field} must be an integer`);
  }
  if (parsed < 0n || parsed > U64_MAX) {
    throw new Error(`${field} is outside the u64 range`);
  }
  return parsed;
}

export function redactErrorText(message) {
  return String(message).replace(/https?:\/\/[^\s)'"]+/g, '[redacted-url]');
}

function setCluster(args, cluster) {
  if (args.cluster && args.cluster !== cluster) {
    throw new Error(`conflicting cluster flags: ${args.cluster} and ${cluster}`);
  }
  args.cluster = cluster;
}

export function parseMintMoreArgs(argv = process.argv) {
  const args = {
    state: null,
    mint: null,
    to: null,
    amount: null,
    keypair: null,
    rpc: null,
    confirm: false,
    cluster: null,
    maxSupply: null,
    decimals: null,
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

  for (let index = 2; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--state':
        args.state = readValue(index, '--state');
        index += 1;
        break;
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
      case '--keypair':
        args.keypair = readValue(index, '--keypair');
        index += 1;
        break;
      case '--rpc':
        args.rpc = readValue(index, '--rpc');
        index += 1;
        break;
      case '--max-supply':
        args.maxSupply = readValue(index, '--max-supply');
        index += 1;
        break;
      case '--decimals':
        args.decimals = readValue(index, '--decimals');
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

  if (args.state && args.mint) {
    throw new Error('pass either --state or --mint, not both');
  }
  if (!args.state && !args.mint) {
    throw new Error('either --state <state.json> or --mint <pubkey> is required');
  }
  if (!args.to) {
    throw new Error('--to <pubkey> is required');
  }
  if (!args.amount) {
    throw new Error('--amount <uiAmount> is required');
  }

  if (args.mint) {
    args.mint = parsePublicKey(args.mint, 'mint').toBase58();
  }
  args.to = parsePublicKey(args.to, 'recipient').toBase58();
  if (args.decimals !== null) {
    args.decimals = parseDecimals(args.decimals, '--decimals');
  }

  return args;
}

export function parseUiAmount(
  value,
  { decimals, field = 'amount', allowZero = false } = {},
) {
  if (typeof value !== 'string') {
    throw new Error(`${field} must be a decimal string`);
  }
  const text = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) {
    throw new Error(`${field} must be a positive decimal number, got "${value}"`);
  }

  const places = parseDecimals(decimals, 'decimals');
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > places) {
    throw new Error(
      `${field} has ${fraction.length} decimal places; this mint supports at most ${places}`,
    );
  }

  const raw = BigInt(`${whole}${fraction.padEnd(places, '0')}`);
  if (raw === 0n && !allowZero) {
    throw new Error(`${field} must be greater than zero`);
  }
  if (raw > U64_MAX) {
    throw new Error(`${field} exceeds the u64 maximum ${U64_MAX}`);
  }
  return raw;
}

export function formatRawAmount(raw, decimals) {
  const value = asU64(raw, 'raw amount');
  const places = parseDecimals(decimals, 'decimals');
  if (places === 0) {
    return value.toString();
  }
  const padded = value.toString().padStart(places + 1, '0');
  const whole = padded.slice(0, -places);
  const fraction = padded.slice(-places).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

export function assertMintAuthority({ mintAuthority, authority }) {
  const actual =
    mintAuthority === null || mintAuthority === undefined
      ? null
      : mintAuthority.toString();
  const expected = authority?.toString?.() ?? String(authority ?? '');

  if (actual === null) {
    throw new Error(
      'mint authority is revoked; this token can never be minted again',
    );
  }
  if (actual !== expected) {
    throw new Error(
      `mint authority mismatch: on-chain ${actual}, loaded keypair ${expected}`,
    );
  }
  return actual;
}

export function assertExpectedDecimals({ expectedDecimals, actualDecimals }) {
  const actual = parseDecimals(actualDecimals, 'on-chain decimals');
  if (expectedDecimals === null || expectedDecimals === undefined) {
    return actual;
  }
  const expected = parseDecimals(expectedDecimals, 'expected decimals');
  if (expected !== actual) {
    throw new Error(
      `mint decimals mismatch: expected ${expected}, on-chain ${actual}`,
    );
  }
  return actual;
}

export function assertWithinMaxSupply({ supply, rawAmount, maxSupplyRaw = null }) {
  const current = asU64(supply, 'current supply');
  const amount = asU64(rawAmount, 'mint amount');
  if (amount === 0n) {
    throw new Error('mint amount must be greater than zero');
  }

  const next = current + amount;
  if (next > U64_MAX) {
    throw new Error(
      `mint would overflow u64 supply: current ${current} + amount ${amount}`,
    );
  }

  if (maxSupplyRaw !== null && maxSupplyRaw !== undefined) {
    const cap = asU64(maxSupplyRaw, 'max supply');
    if (cap < current) {
      throw new Error(
        `max supply ${cap} is below the current supply ${current}`,
      );
    }
    if (next > cap) {
      throw new Error(
        `mint would exceed max supply: current ${current} + amount ${amount} = ${next} > cap ${cap}`,
      );
    }
  }

  return next;
}

export const MIN_MINT_MORE_FEE_LAMPORTS = 1_000_000n;

export function requiredFeeLamports({
  destinationExists,
  rentLamports = 0n,
  feeLamports = MIN_MINT_MORE_FEE_LAMPORTS,
} = {}) {
  const fees = asU64(feeLamports, 'fee lamports');
  if (destinationExists) {
    return fees;
  }
  return fees + asU64(rentLamports, 'ATA rent lamports');
}

export function assertSufficientFeeBalance({
  balance,
  required,
  authority,
  purpose = 'fees',
}) {
  const current = asU64(balance, 'authority balance');
  const need = asU64(required, 'required balance');
  if (current < need) {
    throw new Error(
      `authority ${authority} has ${current} lamports; at least ${need} lamports are required for ${purpose}`,
    );
  }
  return true;
}

export function loadMintState(filePath, { fsImpl = fs } = {}) {
  const resolved = path.resolve(filePath);
  let raw;
  try {
    raw = fsImpl.readFileSync(resolved, 'utf8');
  } catch (error) {
    throw new Error(`unable to read state at ${resolved}: ${error.message}`);
  }

  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    throw new Error(`invalid state JSON at ${resolved}`);
  }

  if (state?.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new Error(
      `unsupported state schema ${state?.schemaVersion}; expected ${STATE_SCHEMA_VERSION}`,
    );
  }
  if (state.status !== 'complete') {
    throw new Error(
      `state ${resolved} is not complete (status: ${state.status}); refuse to mint from a partial deployment`,
    );
  }
  if (!state.mint) {
    throw new Error(`state ${resolved} is missing the mint address`);
  }
  if (!Object.hasOwn(CLUSTERS, state.cluster)) {
    throw new Error(
      `state ${resolved} has unsupported cluster: ${state.cluster}`,
    );
  }
  if (state.expectedAuthorities?.mint === null) {
    throw new Error(
      'deployment state records that the mint authority is revoked; this token cannot be inflated',
    );
  }

  return {
    state,
    path: resolved,
    mint: parsePublicKey(state.mint, 'state mint').toBase58(),
    decimals: parseDecimals(state.token?.decimals, 'state token decimals'),
    cluster: state.cluster,
  };
}

export function resolveMintMoreOptions({
  argv = process.argv,
  env = process.env,
  cwd = process.cwd(),
  fsImpl = fs,
} = {}) {
  const args = parseMintMoreArgs(argv);
  if (args.help || args.version) {
    return args;
  }

  const warnings = [];
  let stateInfo = null;
  let statePath = null;
  let cluster;
  let mint;
  let expectedDecimals = args.decimals;
  let rpcUrl;

  if (args.state) {
    statePath = path.resolve(cwd, expandHome(args.state));
    stateInfo = loadMintState(statePath, { fsImpl });
    if (args.cluster && args.cluster !== stateInfo.cluster) {
      throw new Error(
        `cluster conflict: command line selects ${args.cluster}, state uses ${stateInfo.cluster}`,
      );
    }
    cluster = stateInfo.cluster;
    mint = stateInfo.mint;
    expectedDecimals = stateInfo.decimals;
    if (args.decimals !== null && args.decimals !== stateInfo.decimals) {
      throw new Error(
        `decimals conflict: command line selects ${args.decimals}, state uses ${stateInfo.decimals}`,
      );
    }

    if (args.rpc) {
      rpcUrl = args.rpc;
    } else if (env.RPC_URL) {
      rpcUrl = env.RPC_URL;
    } else if (stateInfo.state.rpc?.url) {
      rpcUrl = stateInfo.state.rpc.url;
    } else if (stateInfo.state.rpc?.custom) {
      throw new Error(
        'RPC URL was redacted from the deployment state; set RPC_URL or pass --rpc with the same endpoint',
      );
    } else {
      rpcUrl = CLUSTERS[cluster];
    }
  } else {
    cluster = args.cluster || env.CLUSTER || 'devnet';
    if (!Object.hasOwn(CLUSTERS, cluster)) {
      throw new Error(
        `unsupported cluster: ${cluster}; expected one of ${Object.keys(CLUSTERS).join(', ')}`,
      );
    }
    mint = args.mint;
    expectedDecimals = args.decimals;
    rpcUrl = args.rpc || env.RPC_URL || CLUSTERS[cluster];
  }

  assertRpcTransportSecurity(rpcUrl);

  if (cluster === 'mainnet-beta' && args.confirm && env.I_MEAN_MAINNET !== 'yes') {
    throw new Error(
      'mainnet transaction blocked: set I_MEAN_MAINNET=yes after verifying the mint, recipient, and amount',
    );
  }

  const keypairPath = path.resolve(
    cwd,
    expandHome(args.keypair || env.KEYPAIR_PATH || '~/.config/solana/id.json'),
  );
  const authority = loadKeypair(keypairPath, { fsImpl });
  const permissionWarning = checkKeypairPermissions(keypairPath, {
    strict: args.confirm,
    fsImpl,
  });
  if (permissionWarning) {
    warnings.push(permissionWarning);
  }
  if (args.to === authority.publicKey.toBase58()) {
    warnings.push(
      'recipient is the same as the mint authority; verify that this is intentional',
    );
  }

  return {
    help: false,
    version: false,
    args,
    state: stateInfo?.state ?? null,
    statePath,
    cluster,
    mint,
    to: args.to,
    amount: args.amount,
    keypairPath,
    authority,
    rpcUrl,
    expectedDecimals,
    maxSupply: args.maxSupply ?? env.MAX_SUPPLY ?? null,
    confirm: args.confirm,
    warnings,
    cwd,
  };
}

export async function prepareMintMore({
  chain,
  authority,
  mint,
  recipient,
  amount,
  expectedDecimals = null,
  maxSupply = null,
} = {}) {
  if (!chain) {
    throw new Error('a chain adapter is required');
  }
  if (!authority?.publicKey) {
    throw new Error('an authority Keypair is required');
  }

  const mintAddress = parsePublicKey(mint, 'mint').toBase58();
  const recipientAddress = parsePublicKey(recipient, 'recipient').toBase58();
  const mintInfo = await chain.getMint({ mint: mintAddress });
  if (!mintInfo) {
    throw new Error(`mint ${mintAddress} was not found on chain`);
  }

  const decimals = assertExpectedDecimals({
    expectedDecimals,
    actualDecimals: mintInfo.decimals,
  });
  const authorityAddress = authority.publicKey.toBase58();
  assertMintAuthority({
    mintAuthority: mintInfo.mintAuthority,
    authority: authorityAddress,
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
  const supplyBefore = asU64(mintInfo.supply, 'current supply');
  const supplyAfter = assertWithinMaxSupply({
    supply: supplyBefore,
    rawAmount,
    maxSupplyRaw,
  });

  const destination = getAssociatedTokenAddressSync(
    new PublicKey(mintAddress),
    new PublicKey(recipientAddress),
  ).toBase58();
  const destinationAccount = await chain.getTokenAccount({
    tokenAccount: destination,
  });
  if (destinationAccount) {
    if (destinationAccount.mint !== mintAddress) {
      throw new Error(
        `destination token account ${destination} belongs to mint ${destinationAccount.mint}, expected ${mintAddress}`,
      );
    }
    if (destinationAccount.owner !== recipientAddress) {
      throw new Error(
        `destination token account ${destination} is owned by ${destinationAccount.owner}, expected ${recipientAddress}`,
      );
    }
  }
  const destinationBefore = destinationAccount
    ? asU64(destinationAccount.amount, 'destination balance')
    : 0n;
  if (destinationBefore + rawAmount > U64_MAX) {
    throw new Error(
      `destination balance would overflow u64: ${destinationBefore} + ${rawAmount}`,
    );
  }

  return {
    mint: mintAddress,
    authority: authorityAddress,
    recipient: recipientAddress,
    decimals,
    amountUi: formatRawAmount(rawAmount, decimals),
    rawAmount,
    maxSupplyUi:
      maxSupplyRaw === null ? null : formatRawAmount(maxSupplyRaw, decimals),
    maxSupplyRaw,
    supplyBefore,
    supplyAfter,
    destination,
    destinationExists: Boolean(destinationAccount),
    destinationBefore,
  };
}

function verificationError({
  message,
  plan,
  signature,
  tokenAccountSignature,
  createdAta,
  supplyAfter,
  destinationAfter,
}) {
  const error = new Error(message);
  error.mintMore = {
    plan,
    signature,
    tokenAccountSignature,
    createdAta,
    supply: {
      before: plan.supplyBefore.toString(),
      after: supplyAfter === null ? null : supplyAfter.toString(),
      delta:
        supplyAfter === null
          ? null
          : (supplyAfter - plan.supplyBefore).toString(),
    },
    destinationBalance: {
      before: plan.destinationBefore.toString(),
      after: destinationAfter === null ? null : destinationAfter.toString(),
    },
  };
  return error;
}

export async function executeMintMore({ chain, authority, plan } = {}) {
  if (!chain || !authority || !plan) {
    throw new Error('chain, authority, and a prepared plan are required');
  }

  const account = await chain.getOrCreateTokenAccount({
    mint: plan.mint,
    owner: plan.recipient,
    payer: authority,
  });
  if (!account || account.tokenAccount !== plan.destination) {
    throw new Error(
      `token account mismatch: expected ${plan.destination}, got ${account?.tokenAccount ?? 'none'}`,
    );
  }

  const signature = await chain.mintTo({
    mint: plan.mint,
    tokenAccount: plan.destination,
    authority,
    amount: plan.rawAmount,
  });
  const tokenAccountSignature = account.signature ?? null;
  const createdAta = Boolean(account.created);

  const afterMint = await chain.getMint({ mint: plan.mint });
  const supplyAfter = afterMint
    ? asU64(afterMint.supply, 'supply after mint')
    : null;
  const afterDestination = await chain.getTokenAccount({
    tokenAccount: plan.destination,
  });
  const destinationAfter = afterDestination
    ? asU64(afterDestination.amount, 'destination balance after mint')
    : null;

  if (supplyAfter === null) {
    throw verificationError({
      message: `supply verification failed: mint ${plan.mint} disappeared after transaction ${signature}`,
      plan,
      signature,
      tokenAccountSignature,
      createdAta,
      supplyAfter,
      destinationAfter,
    });
  }
  if (supplyAfter !== plan.supplyAfter) {
    throw verificationError({
      message:
        `supply verification failed: expected ${plan.supplyAfter}, got ${supplyAfter} ` +
        `(transaction ${signature})`,
      plan,
      signature,
      tokenAccountSignature,
      createdAta,
      supplyAfter,
      destinationAfter,
    });
  }
  if (destinationAfter === null) {
    throw verificationError({
      message: `destination verification failed: token account ${plan.destination} was not found after transaction ${signature}`,
      plan,
      signature,
      tokenAccountSignature,
      createdAta,
      supplyAfter,
      destinationAfter,
    });
  }
  const expectedDestination = plan.destinationBefore + plan.rawAmount;
  if (destinationAfter !== expectedDestination) {
    throw verificationError({
      message:
        `destination verification failed: expected ${expectedDestination}, got ${destinationAfter} ` +
        `(transaction ${signature})`,
      plan,
      signature,
      tokenAccountSignature,
      createdAta,
      supplyAfter,
      destinationAfter,
    });
  }

  return {
    sent: true,
    mint: plan.mint,
    authority: plan.authority,
    recipient: plan.recipient,
    decimals: plan.decimals,
    amountUi: plan.amountUi,
    rawAmount: plan.rawAmount,
    maxSupplyUi: plan.maxSupplyUi,
    maxSupplyRaw: plan.maxSupplyRaw,
    destination: plan.destination,
    destinationExistsBefore: plan.destinationExists,
    createdAta,
    signature,
    tokenAccountSignature,
    supply: {
      before: plan.supplyBefore.toString(),
      after: supplyAfter.toString(),
      delta: (supplyAfter - plan.supplyBefore).toString(),
    },
    destinationBalance: {
      before: plan.destinationBefore.toString(),
      after: destinationAfter.toString(),
    },
  };
}

export async function mintMore({ confirm = false, ...options } = {}) {
  const plan = await prepareMintMore(options);
  if (!confirm) {
    return { sent: false, ...plan };
  }
  return executeMintMore({
    chain: options.chain,
    authority: options.authority,
    plan,
  });
}

export function buildMintAuditRecord({
  cluster,
  rpcUrl,
  plan,
  result = null,
  now = () => new Date(),
  status = 'success',
  error = null,
}) {
  if (!plan) {
    throw new Error('a mint plan is required for the audit record');
  }

  return {
    schemaVersion: MINT_MORE_AUDIT_SCHEMA_VERSION,
    tool: 'mint-more',
    status,
    createdAt: now().toISOString(),
    cluster,
    rpc: redactRpcUrl(rpcUrl),
    mint: plan.mint,
    authority: plan.authority,
    recipient: plan.recipient,
    decimals: plan.decimals,
    amount: {
      ui: plan.amountUi,
      raw: plan.rawAmount.toString(),
    },
    maxSupply:
      plan.maxSupplyRaw === null
        ? null
        : {
            ui: plan.maxSupplyUi,
            raw: plan.maxSupplyRaw.toString(),
          },
    supply: result?.supply ?? {
      before: plan.supplyBefore.toString(),
      after: plan.supplyAfter.toString(),
      delta: plan.rawAmount.toString(),
    },
    destination: {
      address: plan.destination,
      created: Boolean(result?.createdAta),
      balanceBefore:
        result?.destinationBalance?.before ?? plan.destinationBefore.toString(),
      balanceAfter: result?.destinationBalance?.after ?? null,
    },
    transactions: {
      mintTo: result?.signature ?? null,
      createAta: result?.tokenAccountSignature ?? null,
    },
    error: status === 'success' ? null : error ?? null,
  };
}

export function writeMintAuditLog({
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
      `mint-more-${iso}-${randomHex()}.json`,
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

import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair, PublicKey } from '@solana/web3.js';

import {
  MAX_URI_LENGTH,
  assertHttpsUrl,
  loadTokenConfig,
  normalizeTokenConfig,
} from './metadata.js';
import { assertRpcTransportSecurity } from './network.js';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export const CLUSTERS = Object.freeze({
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
  testnet: 'https://api.testnet.solana.com',
  local: 'http://127.0.0.1:8899',
});

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

export function readBool(env, name, fallback) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const value = String(raw).trim().toLowerCase();
  if (TRUE_VALUES.has(value)) {
    return true;
  }
  if (FALSE_VALUES.has(value)) {
    return false;
  }
  throw new Error(
    `${name} must be true or false (accepted: true/false/yes/no/on/off/1/0)`,
  );
}

export function readInt(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function parseArgs(argv = process.argv) {
  const args = {
    dryRun: false,
    confirm: false,
    airdrop: false,
    cluster: null,
    recipient: null,
    keypair: null,
    stateDir: null,
    resume: null,
    metadataUri: null,
    help: false,
    version: false,
  };

  const setCluster = (cluster) => {
    if (args.cluster && args.cluster !== cluster) {
      throw new Error(
        `conflicting cluster flags: ${args.cluster} and ${cluster}`,
      );
    }
    args.cluster = cluster;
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
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--confirm':
        args.confirm = true;
        break;
      case '--airdrop':
        args.airdrop = true;
        break;
      case '--devnet':
        setCluster('devnet');
        break;
      case '--mainnet':
        setCluster('mainnet-beta');
        break;
      case '--testnet':
        setCluster('testnet');
        break;
      case '--local':
        setCluster('local');
        break;
      case '--recipient':
        args.recipient = readValue(index, '--recipient');
        index += 1;
        break;
      case '--keypair':
        args.keypair = readValue(index, '--keypair');
        index += 1;
        break;
      case '--state-dir':
        args.stateDir = readValue(index, '--state-dir');
        index += 1;
        break;
      case '--resume':
        args.resume = readValue(index, '--resume');
        index += 1;
        break;
      case '--metadata-uri':
        args.metadataUri = readValue(index, '--metadata-uri');
        index += 1;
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

  if (args.dryRun && args.confirm) {
    throw new Error('cannot combine --dry-run and --confirm');
  }

  return args;
}

export function expandHome(value) {
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function loadKeypair(
  keypairPath,
  {
    allowMissing = false,
    fsImpl = fs,
    keypairFactory = Keypair.generate,
  } = {},
) {
  let raw;
  try {
    raw = fsImpl.readFileSync(keypairPath, 'utf8');
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') {
      return keypairFactory();
    }
    throw new Error(
      `unable to read keypair at ${keypairPath}: ${error.message}. Run "npm run keygen -- ./keypair.json" and fund the public key.`,
    );
  }

  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    throw new Error(`invalid keypair JSON at ${keypairPath}`);
  }

  try {
    if (!Array.isArray(values) || values.length !== 64) {
      throw new Error('expected a 64-byte secret key array');
    }
    return Keypair.fromSecretKey(Uint8Array.from(values));
  } catch (error) {
    throw new Error(`invalid keypair at ${keypairPath}: ${error.message}`);
  }
}

export function checkKeypairPermissions(
  keypairPath,
  { strict = false, fsImpl = fs } = {},
) {
  if (process.platform === 'win32') {
    return null;
  }

  let stat;
  try {
    stat = fsImpl.statSync(keypairPath);
  } catch {
    return null;
  }

  const mode = stat.mode & 0o777;
  if ((mode & 0o077) === 0) {
    return null;
  }

  const warning =
    `keypair file is readable by group/others (mode ${mode.toString(8)}); ` +
    `run: chmod 600 ${keypairPath}`;
  if (strict) {
    throw new Error(warning);
  }
  return warning;
}

function parsePublicKey(value, field) {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${field} is not a valid Solana public key: ${value}`);
  }
}

export function loadConfig({
  argv = process.argv,
  env = process.env,
  tokenConfigPath,
  tokenConfig,
  cwd = process.cwd(),
  fsImpl = fs,
  keypairFactory = Keypair.generate,
} = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    return { help: true, args };
  }
  if (args.version) {
    return { version: true, args };
  }

  const cluster = args.cluster || env.CLUSTER || 'devnet';
  if (!Object.hasOwn(CLUSTERS, cluster)) {
    throw new Error(
      `unsupported cluster: ${cluster}; expected one of ${Object.keys(CLUSTERS).join(', ')}`,
    );
  }

  const rpcUrl = env.RPC_URL || CLUSTERS[cluster];
  try {
    new URL(rpcUrl);
  } catch {
    throw new Error(`invalid RPC_URL: ${rpcUrl}`);
  }
  assertRpcTransportSecurity(rpcUrl);

  const resolvedTokenConfigPath =
    tokenConfigPath || env.TOKEN_CONFIG || path.join(ROOT, 'token.config.json');
  const token = tokenConfig
    ? normalizeTokenConfig(tokenConfig)
    : loadTokenConfig(resolvedTokenConfigPath, { fsImpl });

  const metadataUri = args.metadataUri || env.METADATA_URI || token.metadataUri;
  assertHttpsUrl(metadataUri, 'metadataUri');
  if (metadataUri.length > MAX_URI_LENGTH) {
    throw new Error(`metadataUri must be at most ${MAX_URI_LENGTH} characters`);
  }

  const keypairPath = path.resolve(
    cwd,
    expandHome(args.keypair || env.KEYPAIR_PATH || '~/.config/solana/id.json'),
  );

  const warnings = [];
  const isRealRun = args.confirm && !args.dryRun;
  const keypair = loadKeypair(keypairPath, {
    allowMissing: !isRealRun,
    fsImpl,
    keypairFactory,
  });

  const permissionWarning = checkKeypairPermissions(keypairPath, {
    strict: isRealRun,
    fsImpl,
  });
  if (permissionWarning) {
    warnings.push(permissionWarning);
  }

  const payer = keypair.publicKey.toBase58();

  const recipientRaw = args.recipient || env.RECIPIENT_WALLET;
  if (!recipientRaw && isRealRun) {
    throw new Error(
      'RECIPIENT_WALLET is required for a real run; pass --recipient <address> or set RECIPIENT_WALLET',
    );
  }
  const recipient = recipientRaw
    ? parsePublicKey(recipientRaw, 'recipient')
    : keypair.publicKey;

  const updateAuthorityRaw = env.UPDATE_AUTHORITY || recipient.toBase58();
  const updateAuthority = parsePublicKey(updateAuthorityRaw, 'UPDATE_AUTHORITY');

  const revokeMintAuthority = readBool(env, 'REVOKE_MINT_AUTHORITY', true);
  const revokeFreezeAuthority = readBool(env, 'REVOKE_FREEZE_AUTHORITY', true);
  const immutableMetadata = readBool(env, 'IMMUTABLE_METADATA', false);
  const airdrop = args.airdrop || readBool(env, 'AIRDROP', false);
  const isMainnet = cluster === 'mainnet-beta';

  if (isRealRun && isMainnet && env.I_MEAN_MAINNET !== 'yes') {
    throw new Error(
      'mainnet transaction blocked: set I_MEAN_MAINNET=yes after verifying the recipient and token config',
    );
  }

  if (updateAuthority.toBase58() !== recipient.toBase58()) {
    warnings.push(
      'metadata update authority differs from recipient; verify you control the update authority key before launch',
    );
  }

  if (isMainnet && !immutableMetadata) {
    warnings.push(
      'metadata will remain mutable on mainnet; the update authority can change the token URI after launch',
    );
  }

  if (recipient.toBase58() === payer) {
    warnings.push(
      'recipient is the same as the payer; verify that this is intentional before launch',
    );
  }

  const stateDir = path.resolve(cwd, args.stateDir || env.STATE_DIR || 'deployments');
  const resumeRaw = args.resume || env.RESUME_STATE;
  const resumePath = resumeRaw ? path.resolve(cwd, resumeRaw) : null;
  if (resumePath && !fsImpl.existsSync(resumePath)) {
    throw new Error(`resume file not found: ${resumePath}`);
  }

  return {
    help: false,
    version: false,
    args,
    cluster,
    rpcUrl,
    isMainnet,
    isRealRun,
    dryRun: args.dryRun || !args.confirm,
    confirm: args.confirm,
    keypairPath,
    keypair,
    payer,
    recipient: recipient.toBase58(),
    updateAuthority: updateAuthority.toBase58(),
    token,
    name: token.name,
    symbol: token.symbol,
    decimals: token.decimals,
    supply: token.supply,
    image: token.image,
    metadataUri,
    revokeMintAuthority,
    revokeFreezeAuthority,
    immutableMetadata,
    airdrop,
    stateDir,
    resumePath,
    warnings,
  };
}

export function printHelp() {
  console.log(`MtF Coin deployment tool

Usage:
  npm run dry-run
  npm run create:devnet
  npm run create:mainnet

Flags:
  --dry-run            Validate config and print the plan; no transaction
  --confirm            Required for a real transaction
  --airdrop            Request devnet SOL if the payer is short
  --devnet             Use Solana devnet (default)
  --mainnet            Use Solana mainnet-beta
  --testnet            Use Solana testnet
  --local              Use http://127.0.0.1:8899
  --recipient <pubkey> Recipient; update authority defaults to this
  --keypair <path>     Payer keypair JSON (mode 600)
  --state-dir <path>   Deployment state directory (default: deployments/)
  --resume <path>      Resume a saved deployment state
  --metadata-uri <url> Override the metadata JSON URL
  -h, --help           Show this help
  -v, --version        Show the version

Environment variables: see .env.example.
`);
}

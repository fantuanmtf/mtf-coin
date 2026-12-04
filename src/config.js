import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair, PublicKey } from '@solana/web3.js';

const CLUSTERS = {
  devnet: 'https://api.devnet.solana.com',
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
};

export function parseArgs(argv = process.argv) {
  const args = {
    dryRun: false,
    confirm: false,
    airdrop: false,
    cluster: null,
    recipient: null,
    keypair: null,
    help: false,
  };

  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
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
        args.cluster = 'devnet';
        break;
      case '--mainnet':
        args.cluster = 'mainnet-beta';
        break;
      case '--recipient':
        args.recipient = argv[++i];
        break;
      case '--keypair':
        args.keypair = argv[++i];
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

function loadKeypair(keypairPath, { allowMissing = false } = {}) {
  if (keypairPath && fs.existsSync(keypairPath)) {
    const raw = JSON.parse(fs.readFileSync(keypairPath, 'utf8'));
    if (!Array.isArray(raw)) {
      throw new Error(`Keypair file must be a JSON array: ${keypairPath}`);
    }
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }

  if (allowMissing) {
    return Keypair.generate();
  }

  throw new Error(
    `Keypair not found at ${keypairPath}. Set KEYPAIR_PATH or create one with: npm run keygen -- ./keypair.json`,
  );
}

function readInt(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got: ${raw}`);
  }
  return value;
}

function readBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} must be true/false, got: ${raw}`);
}

export function loadConfig(argv = process.argv) {
  const args = parseArgs(argv);
  if (args.help) {
    return { help: true, args };
  }

  const cluster = args.cluster || process.env.CLUSTER || 'devnet';
  if (!CLUSTERS[cluster]) {
    throw new Error(`CLUSTER must be one of ${Object.keys(CLUSTERS).join(', ')}, got: ${cluster}`);
  }

  const rpcUrl = process.env.RPC_URL || CLUSTERS[cluster];
  const keypairPath =
    args.keypair || process.env.KEYPAIR_PATH || path.join(os.homedir(), '.config/solana/id.json');
  const keypair = loadKeypair(keypairPath, { allowMissing: args.dryRun });
  const payer = keypair.publicKey.toBase58();

  const recipientRaw = args.recipient || process.env.RECIPIENT_WALLET;
  if (args.confirm && !recipientRaw) {
    throw new Error('RECIPIENT_WALLET is required for a real run. Set the friend wallet explicitly.');
  }

  let recipient;
  try {
    recipient = new PublicKey(recipientRaw || payer).toBase58();
  } catch {
    throw new Error(`RECIPIENT_WALLET is not a valid Solana address: ${recipientRaw}`);
  }

  const name = process.env.TOKEN_NAME || 'MtF Coin';
  const symbol = process.env.TOKEN_SYMBOL || 'MTF';
  if (name.length === 0 || name.length > 32) {
    throw new Error('TOKEN_NAME must be 1-32 characters');
  }
  if (symbol.length === 0 || symbol.length > 10) {
    throw new Error('TOKEN_SYMBOL must be 1-10 characters');
  }

  const decimals = readInt('TOKEN_DECIMALS', 6, { min: 0, max: 9 });
  const supply = readInt('TOKEN_SUPPLY', 1_000_000_000, { min: 1 });
  const metadataUri = process.env.METADATA_URI || (args.dryRun ? 'https://example.com/mtf-coin.json' : null);

  if (args.confirm && !metadataUri) {
    throw new Error(
      'METADATA_URI is required for a real run. Upload metadata/token.json and set METADATA_URI.',
    );
  }
  if (metadataUri && metadataUri.length > 200) {
    throw new Error('METADATA_URI must be at most 200 characters (Metaplex limit)');
  }

  const revokeMintAuthority = readBool('REVOKE_MINT_AUTHORITY', false);
  const revokeFreezeAuthority = readBool('REVOKE_FREEZE_AUTHORITY', true);
  const immutableMetadata = readBool('IMMUTABLE_METADATA', false);
  const isMainnet = cluster === 'mainnet-beta' || /mainnet/i.test(rpcUrl);

  if (args.confirm && !args.dryRun && isMainnet && process.env.I_MEAN_MAINNET !== 'yes') {
    throw new Error(
      'Refusing mainnet run. Set I_MEAN_MAINNET=yes to confirm you understand this spends real SOL.',
    );
  }

  return {
    help: false,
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
  };
}

export function printHelp() {
  console.log(`Usage: node src/create-token.js [options]

Options:
  --dry-run              Validate config and print the plan without sending transactions
  --confirm              Send transactions (required for a real run)
  --devnet               Use Solana devnet (default)
  --mainnet              Use Solana mainnet-beta (requires I_MEAN_MAINNET=yes)
  --airdrop              Request a devnet airdrop if the payer balance is low
  --recipient <PUBKEY>   Recipient wallet (defaults to payer)
  --keypair <PATH>       Path to a Solana keypair JSON file
  -h, --help             Show this help

Environment variables: see .env.example
`);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';

import {
  loadConfig,
  parseArgs,
  readBool,
} from '../../src/config.js';

const VALID_TOKEN = Object.freeze({
  name: 'MtF Coin',
  symbol: 'MTF',
  decimals: 6,
  supply: '1000000000',
  description: 'A trans meme coin for tipping. No intrinsic value, no promises.',
  image: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/assets/logo-512.png',
  externalUrl: 'https://github.com/fantuanmtf/mtf-coin',
  metadataUri: 'https://raw.githubusercontent.com/fantuanmtf/mtf-coin/main/metadata/token.json',
});

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeKeypair(dir, keypair, mode = 0o600) {
  const file = path.join(dir, 'payer.json');
  fs.writeFileSync(file, JSON.stringify(Array.from(keypair.secretKey)), { mode });
  fs.chmodSync(file, mode);
  return file;
}

function realRun(t) {
  const dir = tempDir(t);
  const payer = Keypair.generate();
  const recipient = Keypair.generate();
  const keypairPath = writeKeypair(dir, payer);
  return {
    dir,
    payer,
    recipient,
    keypairPath,
    env: {
      CLUSTER: 'devnet',
      KEYPAIR_PATH: keypairPath,
      RECIPIENT_WALLET: recipient.publicKey.toBase58(),
      METADATA_URI: VALID_TOKEN.metadataUri,
    },
  };
}

test('parseArgs accepts the supported deployment flags', () => {
  const args = parseArgs([
    'node',
    'src/create-token.js',
    '--confirm',
    '--devnet',
    '--airdrop',
    '--recipient',
    'recipient-address',
    '--state-dir',
    'my-states',
  ]);

  assert.equal(args.confirm, true);
  assert.equal(args.cluster, 'devnet');
  assert.equal(args.airdrop, true);
  assert.equal(args.recipient, 'recipient-address');
  assert.equal(args.stateDir, 'my-states');
});

test('parseArgs rejects unknown flags, missing values and conflicting clusters', () => {
  assert.throws(() => parseArgs(['node', 'x', '--wat']), /unknown argument/i);
  assert.throws(() => parseArgs(['node', 'x', '--recipient']), /requires a value/i);
  assert.throws(
    () => parseArgs(['node', 'x', '--devnet', '--mainnet']),
    /conflicting cluster/i,
  );
  assert.throws(
    () => parseArgs(['node', 'x', '--dry-run', '--confirm']),
    /dry-run.*confirm|cannot combine/i,
  );
});

test('readBool accepts common truthy and falsy spellings', () => {
  assert.equal(readBool({ FLAG: 'yes' }, 'FLAG', false), true);
  assert.equal(readBool({ FLAG: 'ON' }, 'FLAG', false), true);
  assert.equal(readBool({ FLAG: '0' }, 'FLAG', true), false);
  assert.equal(readBool({ FLAG: 'off' }, 'FLAG', true), false);
  assert.equal(readBool({}, 'FLAG', true), true);
  assert.throws(() => readBool({ FLAG: 'maybe' }, 'FLAG', false), /FLAG.*true.*false/i);
});

test('loadConfig uses token.config.json values and safe authority defaults', (t) => {
  const setup = realRun(t);
  const config = loadConfig({
    argv: ['node', 'x', '--confirm', '--devnet'],
    env: setup.env,
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });

  assert.equal(config.confirm, true);
  assert.equal(config.cluster, 'devnet');
  assert.equal(config.name, 'MtF Coin');
  assert.equal(config.symbol, 'MTF');
  assert.equal(config.decimals, 6);
  assert.equal(config.supply, '1000000000');
  assert.equal(config.metadataUri, VALID_TOKEN.metadataUri);
  assert.equal(config.revokeMintAuthority, true);
  assert.equal(config.revokeFreezeAuthority, true);
  assert.equal(config.immutableMetadata, false);
  assert.equal(config.recipient, setup.recipient.publicKey.toBase58());
  assert.equal(config.updateAuthority, setup.recipient.publicKey.toBase58());
  assert.equal(config.isMainnet, false);
  assert.equal(path.isAbsolute(config.stateDir), true);
});

test('loadConfig requires RECIPIENT_WALLET for a real run', (t) => {
  const setup = realRun(t);
  delete setup.env.RECIPIENT_WALLET;

  assert.throws(
    () => loadConfig({
      argv: ['node', 'x', '--confirm', '--devnet'],
      env: setup.env,
      tokenConfig: VALID_TOKEN,
      cwd: setup.dir,
    }),
    /RECIPIENT_WALLET is required/i,
  );
});

test('loadConfig requires I_MEAN_MAINNET=yes before a mainnet run', (t) => {
  const setup = realRun(t);

  assert.throws(
    () => loadConfig({
      argv: ['node', 'x', '--confirm', '--mainnet'],
      env: setup.env,
      tokenConfig: VALID_TOKEN,
      cwd: setup.dir,
    }),
    /I_MEAN_MAINNET/,
  );

  const config = loadConfig({
    argv: ['node', 'x', '--confirm', '--mainnet'],
    env: { ...setup.env, I_MEAN_MAINNET: 'yes' },
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });
  assert.equal(config.isMainnet, true);
});

test('loadConfig generates a throwaway keypair for a dry run', (t) => {
  const setup = realRun(t);
  const config = loadConfig({
    argv: ['node', 'x', '--dry-run', '--devnet'],
    env: {
      CLUSTER: 'devnet',
      KEYPAIR_PATH: path.join(setup.dir, 'missing.json'),
    },
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });

  assert.equal(config.confirm, false);
  assert.ok(config.payer);
  assert.match(config.payer, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
});

test('loadConfig refuses a group/world-readable keypair for a real run', (t) => {
  const setup = realRun(t);
  fs.chmodSync(setup.keypairPath, 0o644);

  assert.throws(
    () => loadConfig({
      argv: ['node', 'x', '--confirm', '--devnet'],
      env: setup.env,
      tokenConfig: VALID_TOKEN,
      cwd: setup.dir,
    }),
    /chmod 600/,
  );
});

test('loadConfig warns about a group/world-readable keypair during a dry run', (t) => {
  const setup = realRun(t);
  fs.chmodSync(setup.keypairPath, 0o644);

  const config = loadConfig({
    argv: ['node', 'x', '--dry-run', '--devnet'],
    env: setup.env,
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });

  assert.ok(config.warnings.some((warning) => /chmod 600/.test(warning)));
});

test('loadConfig honours UPDATE_AUTHORITY and authority env overrides', (t) => {
  const setup = realRun(t);
  const updateAuthority = Keypair.generate().publicKey.toBase58();
  const config = loadConfig({
    argv: ['node', 'x', '--confirm', '--devnet'],
    env: {
      ...setup.env,
      UPDATE_AUTHORITY: updateAuthority,
      REVOKE_MINT_AUTHORITY: 'false',
      REVOKE_FREEZE_AUTHORITY: 'false',
      IMMUTABLE_METADATA: 'true',
    },
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });

  assert.equal(config.updateAuthority, updateAuthority);
  assert.equal(config.revokeMintAuthority, false);
  assert.equal(config.revokeFreezeAuthority, false);
  assert.equal(config.immutableMetadata, true);
});

test('loadConfig warns when the metadata update authority differs from recipient', (t) => {
  const setup = realRun(t);
  const updateAuthority = Keypair.generate().publicKey.toBase58();
  const config = loadConfig({
    argv: ['node', 'x', '--confirm', '--devnet'],
    env: { ...setup.env, UPDATE_AUTHORITY: updateAuthority },
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });

  assert.equal(config.updateAuthority, updateAuthority);
  assert.ok(
    config.warnings.some((warning) => /update authority differs from recipient/i.test(warning)),
  );
});

test('loadConfig warns about mutable metadata on mainnet', (t) => {
  const setup = realRun(t);
  const config = loadConfig({
    argv: ['node', 'x', '--mainnet', '--dry-run'],
    env: setup.env,
    tokenConfig: VALID_TOKEN,
    cwd: setup.dir,
  });

  assert.equal(config.isMainnet, true);
  assert.ok(
    config.warnings.some((warning) => /mutable on mainnet/i.test(warning)),
  );
});

test('loadConfig rejects an unsupported cluster and a missing resume file', (t) => {
  const setup = realRun(t);

  assert.throws(
    () => loadConfig({
      argv: ['node', 'x', '--confirm'],
      env: { ...setup.env, CLUSTER: 'moonnet' },
      tokenConfig: VALID_TOKEN,
      cwd: setup.dir,
    }),
    /unsupported cluster/i,
  );

  assert.throws(
    () => loadConfig({
      argv: ['node', 'x', '--confirm', '--devnet', '--resume', 'missing.json'],
      env: setup.env,
      tokenConfig: VALID_TOKEN,
      cwd: setup.dir,
    }),
    /resume file.*not found/i,
  );
});

test('loadConfig refuses an insecure remote RPC URL', (t) => {
  const setup = realRun(t);

  assert.throws(
    () => loadConfig({
      argv: ['node', 'x', '--confirm', '--devnet'],
      env: { ...setup.env, RPC_URL: 'http://rpc.example.com' },
      tokenConfig: VALID_TOKEN,
      cwd: setup.dir,
    }),
    /HTTPS/i,
  );
});

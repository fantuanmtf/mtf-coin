import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Keypair } from '@solana/web3.js';

import {
  U64_MAX,
  assertExpectedDecimals,
  assertMintAuthority,
  assertSufficientFeeBalance,
  assertWithinMaxSupply,
  buildMintAuditRecord,
  parseMintMoreArgs,
  parseUiAmount,
  redactErrorText,
  requiredFeeLamports,
  resolveMintMoreOptions,
  writeMintAuditLog,
} from '../../src/mint-more.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-mint-more-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeKeypair(dir, keypair) {
  const file = path.join(dir, 'authority.json');
  fs.writeFileSync(file, `${JSON.stringify(Array.from(keypair.secretKey))}\n`, {
    mode: 0o600,
  });
  return file;
}

function writeState(dir, { cluster = 'devnet', mint, authority, decimals = 6 } = {}) {
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        status: 'complete',
        cluster,
        rpc:
          cluster === 'mainnet-beta'
            ? {
                url: null,
                host: null,
                custom: true,
                local: false,
              }
            : {
                url: 'https://api.devnet.solana.com',
                host: 'api.devnet.solana.com',
                custom: false,
                local: false,
              },
        token: { decimals, supply: '1000000' },
        expectedAuthorities: {
          mint: authority?.publicKey.toBase58() ?? null,
          freeze: null,
        },
        mint: mint?.toBase58() ?? null,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return file;
}

test('parseMintMoreArgs accepts the documented flags', () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const to = Keypair.generate().publicKey.toBase58();
  const args = parseMintMoreArgs([
    'node',
    'scripts/mint-more.js',
    '--mint',
    mint,
    '--to',
    to,
    '--amount',
    '250.5',
    '--keypair',
    '/tmp/authority.json',
    '--rpc',
    'https://api.devnet.solana.com',
    '--devnet',
    '--confirm',
    '--max-supply',
    '1000000',
    '--decimals',
    '6',
  ]);

  assert.equal(args.mint, mint);
  assert.equal(args.to, to);
  assert.equal(args.amount, '250.5');
  assert.equal(args.keypair, '/tmp/authority.json');
  assert.equal(args.rpc, 'https://api.devnet.solana.com');
  assert.equal(args.cluster, 'devnet');
  assert.equal(args.confirm, true);
  assert.equal(args.maxSupply, '1000000');
  assert.equal(args.decimals, 6);
});

test('parseMintMoreArgs rejects conflicting clusters and missing targets', () => {
  const mint = Keypair.generate().publicKey.toBase58();
  const to = Keypair.generate().publicKey.toBase58();
  const base = ['node', 'mint-more', '--to', to, '--amount', '1'];

  assert.throws(
    () => parseMintMoreArgs([...base, '--mint', mint, '--devnet', '--mainnet']),
    /conflicting cluster flags/i,
  );
  assert.throws(
    () => parseMintMoreArgs([...base, '--mint', mint, '--state', 'state.json']),
    /either --state or --mint/i,
  );
  assert.throws(
    () => parseMintMoreArgs(['node', 'mint-more', '--to', to, '--amount', '1']),
    /--state.*--mint/i,
  );
  assert.throws(
    () => parseMintMoreArgs(['node', 'mint-more', '--mint', mint, '--amount', '1']),
    /--to/i,
  );
  assert.throws(
    () => parseMintMoreArgs(['node', 'mint-more', '--mint', mint, '--to', to]),
    /--amount/i,
  );
  assert.throws(
    () => parseMintMoreArgs([...base, '--mint', mint, '--wat']),
    /unknown argument/i,
  );
  assert.throws(
    () => parseMintMoreArgs([...base, '--mint']),
    /--mint requires a value/i,
  );
});

test('parseMintMoreArgs validates public keys and decimals early', () => {
  const to = Keypair.generate().publicKey.toBase58();

  assert.throws(
    () => parseMintMoreArgs(['node', 'mint-more', '--mint', 'not-a-key', '--to', to, '--amount', '1']),
    /valid Solana public key/i,
  );
  assert.throws(
    () =>
      parseMintMoreArgs([
        'node',
        'mint-more',
        '--mint',
        Keypair.generate().publicKey.toBase58(),
        '--to',
        'not-a-key',
        '--amount',
        '1',
      ]),
    /valid Solana public key/i,
  );
  assert.throws(
    () =>
      parseMintMoreArgs([
        'node',
        'mint-more',
        '--mint',
        Keypair.generate().publicKey.toBase58(),
        '--to',
        to,
        '--amount',
        '1',
        '--decimals',
        '256',
      ]),
    /decimals/i,
  );
});

test('parseUiAmount converts exact UI strings to raw u64 amounts', () => {
  assert.equal(parseUiAmount('1', { decimals: 6 }), 1_000_000n);
  assert.equal(parseUiAmount('250.5', { decimals: 6 }), 250_500_000n);
  assert.equal(parseUiAmount('0.000001', { decimals: 6 }), 1n);
  assert.equal(parseUiAmount('0001.20', { decimals: 6 }), 1_200_000n);
  assert.equal(parseUiAmount('42', { decimals: 0 }), 42n);
  assert.equal(parseUiAmount(' 7 ', { decimals: 2 }), 700n);
});

test('parseUiAmount rejects zero, negative, fractional, and non-decimal input', () => {
  for (const value of ['0', '0.0', '-1', '+1', '1e6', '1,000', '', '1.', '.5', 'one']) {
    assert.throws(
      () => parseUiAmount(value, { decimals: 6 }),
      /amount/i,
      `expected ${JSON.stringify(value)} to be rejected`,
    );
  }

  assert.throws(
    () => parseUiAmount('1.0000001', { decimals: 6 }),
    /decimal places/i,
  );
  assert.throws(
    () => parseUiAmount('1', { decimals: -1 }),
    /decimals/i,
  );
});

test('parseUiAmount allows a zero cap and enforces the u64 ceiling', () => {
  assert.equal(parseUiAmount('0', { decimals: 6, allowZero: true }), 0n);
  assert.equal(parseUiAmount(U64_MAX.toString(), { decimals: 0 }), U64_MAX);
  assert.throws(
    () => parseUiAmount((U64_MAX + 1n).toString(), { decimals: 0 }),
    /u64|overflow/i,
  );
});

test('assertWithinMaxSupply accepts the cap boundary and rejects excess or overflow', () => {
  assert.equal(
    assertWithinMaxSupply({ supply: 100n, rawAmount: 50n, maxSupplyRaw: 150n }),
    150n,
  );
  assert.throws(
    () =>
      assertWithinMaxSupply({
        supply: 100n,
        rawAmount: 51n,
        maxSupplyRaw: 150n,
      }),
    /max supply/i,
  );
  assert.throws(
    () =>
      assertWithinMaxSupply({
        supply: 100n,
        rawAmount: 1n,
        maxSupplyRaw: 99n,
      }),
    /below.*current supply/i,
  );
  assert.throws(
    () =>
      assertWithinMaxSupply({
        supply: U64_MAX,
        rawAmount: 1n,
        maxSupplyRaw: null,
      }),
    /overflow/i,
  );
  assert.equal(assertWithinMaxSupply({ supply: 100n, rawAmount: 5n }), 105n);
});

test('assertMintAuthority requires the loaded keypair to match on-chain authority', () => {
  const authority = Keypair.generate().publicKey.toBase58();
  assert.doesNotThrow(() =>
    assertMintAuthority({ mintAuthority: authority, authority }),
  );
  assert.throws(
    () => assertMintAuthority({ mintAuthority: null, authority }),
    /revoked/i,
  );
  assert.throws(
    () =>
      assertMintAuthority({
        mintAuthority: Keypair.generate().publicKey.toBase58(),
        authority,
      }),
    /mint authority mismatch/i,
  );
});

test('assertExpectedDecimals checks optional expected precision', () => {
  assert.doesNotThrow(() =>
    assertExpectedDecimals({ expectedDecimals: null, actualDecimals: 6 }),
  );
  assert.doesNotThrow(() =>
    assertExpectedDecimals({ expectedDecimals: 6, actualDecimals: 6 }),
  );
  assert.throws(
    () => assertExpectedDecimals({ expectedDecimals: 9, actualDecimals: 6 }),
    /decimals mismatch/i,
  );
  assert.throws(
    () => assertExpectedDecimals({ expectedDecimals: 256, actualDecimals: 6 }),
    /decimals/i,
  );
});

test('requiredFeeLamports adds ATA rent only when the destination is missing', () => {
  assert.equal(
    requiredFeeLamports({
      destinationExists: true,
      rentLamports: 2_039_280n,
      feeLamports: 1_000_000n,
    }),
    1_000_000n,
  );
  assert.equal(
    requiredFeeLamports({
      destinationExists: false,
      rentLamports: 2_039_280n,
      feeLamports: 1_000_000n,
    }),
    3_039_280n,
  );
});

test('assertSufficientFeeBalance rejects an authority that cannot pay fees', () => {
  const authority = Keypair.generate().publicKey.toBase58();
  assert.doesNotThrow(() =>
    assertSufficientFeeBalance({
      balance: 3_039_280n,
      required: 3_039_280n,
      authority,
    }),
  );
  assert.throws(
    () =>
      assertSufficientFeeBalance({
        balance: 0n,
        required: 3_039_280n,
        authority,
      }),
    /at least 3039280 lamports/,
  );
});

test('redactErrorText removes URL-shaped secrets from error messages', () => {
  assert.equal(
    redactErrorText(
      'RPC failed at https://user:SUPER_SECRET@rpc.example.com/path?api-key=SECOND_SECRET',
    ),
    'RPC failed at [redacted-url]',
  );
  assert.equal(redactErrorText('plain failure'), 'plain failure');
});

test('resolveMintMoreOptions loads a complete state and keypair', (t) => {
  const dir = tempDir(t);
  const authority = Keypair.generate();
  const mint = Keypair.generate().publicKey;
  const to = Keypair.generate().publicKey.toBase58();
  const keypairPath = writeKeypair(dir, authority);
  const statePath = writeState(dir, { mint, authority });

  const options = resolveMintMoreOptions({
    argv: [
      'node',
      'mint-more',
      '--state',
      statePath,
      '--to',
      to,
      '--amount',
      '250.5',
      '--keypair',
      keypairPath,
      '--max-supply',
      '1000000',
    ],
    env: {},
    cwd: dir,
  });

  assert.equal(options.help, false);
  assert.equal(options.cluster, 'devnet');
  assert.equal(options.mint, mint.toBase58());
  assert.equal(options.to, to);
  assert.equal(options.amount, '250.5');
  assert.equal(options.authority.publicKey.toBase58(), authority.publicKey.toBase58());
  assert.equal(options.expectedDecimals, 6);
  assert.equal(options.rpcUrl, 'https://api.devnet.solana.com');
  assert.equal(options.confirm, false);
  assert.equal(options.maxSupply, '1000000');
  assert.equal(options.statePath, statePath);
});

test('resolveMintMoreOptions refuses cluster conflicts, revoked state, and redacted RPC', (t) => {
  const dir = tempDir(t);
  const authority = Keypair.generate();
  const mint = Keypair.generate().publicKey;
  const to = Keypair.generate().publicKey.toBase58();
  const keypairPath = writeKeypair(dir, authority);
  const statePath = writeState(dir, { mint, authority });

  assert.throws(
    () =>
      resolveMintMoreOptions({
        argv: [
          'node',
          'mint-more',
          '--state',
          statePath,
          '--to',
          to,
          '--amount',
          '1',
          '--keypair',
          keypairPath,
          '--mainnet',
        ],
        env: {},
        cwd: dir,
      }),
    /cluster/i,
  );

  const revokedPath = writeState(dir, { mint, authority: null });
  assert.throws(
    () =>
      resolveMintMoreOptions({
        argv: [
          'node',
          'mint-more',
          '--state',
          revokedPath,
          '--to',
          to,
          '--amount',
          '1',
          '--keypair',
          keypairPath,
        ],
        env: {},
        cwd: dir,
      }),
    /revoked/i,
  );

  const mainnetPath = writeState(dir, {
    cluster: 'mainnet-beta',
    mint,
    authority,
  });
  assert.throws(
    () =>
      resolveMintMoreOptions({
        argv: [
          'node',
          'mint-more',
          '--state',
          mainnetPath,
          '--to',
          to,
          '--amount',
          '1',
          '--keypair',
          keypairPath,
        ],
        env: {},
        cwd: dir,
      }),
    /redacted|RPC_URL/i,
  );

  const options = resolveMintMoreOptions({
    argv: [
      'node',
      'mint-more',
      '--state',
      mainnetPath,
      '--to',
      to,
      '--amount',
      '1',
      '--keypair',
      keypairPath,
    ],
    env: { RPC_URL: 'https://rpc.example.com/key' },
    cwd: dir,
  });
  assert.equal(options.cluster, 'mainnet-beta');
  assert.equal(options.rpcUrl, 'https://rpc.example.com/key');
});

test('resolveMintMoreOptions refuses a confirmed mainnet run without I_MEAN_MAINNET', (t) => {
  const dir = tempDir(t);
  const authority = Keypair.generate();
  const keypairPath = writeKeypair(dir, authority);
  const to = Keypair.generate().publicKey.toBase58();
  const mint = Keypair.generate().publicKey.toBase58();

  assert.throws(
    () =>
      resolveMintMoreOptions({
        argv: [
          'node',
          'mint-more',
          '--mint',
          mint,
          '--to',
          to,
          '--amount',
          '1',
          '--keypair',
          keypairPath,
          '--mainnet',
          '--confirm',
        ],
        env: {},
        cwd: dir,
      }),
    /I_MEAN_MAINNET/,
  );

  assert.doesNotThrow(() =>
    resolveMintMoreOptions({
      argv: [
        'node',
        'mint-more',
        '--mint',
        mint,
        '--to',
        to,
        '--amount',
        '1',
        '--keypair',
        keypairPath,
        '--mainnet',
        '--confirm',
      ],
      env: { I_MEAN_MAINNET: 'yes' },
      cwd: dir,
    }),
  );
});

test('writeMintAuditLog creates a unique 0600 JSON record without the RPC secret', (t) => {
  const dir = tempDir(t);
  const now = new Date('2026-12-05T08:15:30.123Z');
  const plan = {
    mint: Keypair.generate().publicKey.toBase58(),
    authority: Keypair.generate().publicKey.toBase58(),
    recipient: Keypair.generate().publicKey.toBase58(),
    decimals: 6,
    amountUi: '250.5',
    rawAmount: 250_500_000n,
    maxSupplyUi: '1000000',
    maxSupplyRaw: 1_000_000_000_000n,
    supplyBefore: 100_000_000_000n,
    supplyAfter: 100_250_500_000n,
    destination: Keypair.generate().publicKey.toBase58(),
    destinationExists: false,
    destinationBefore: 0n,
  };
  const result = {
    signature: 'signature',
    tokenAccountSignature: 'ata-signature',
    createdAta: true,
    supply: { before: '100000000000', after: '100250500000', delta: '250500000' },
    destinationBalance: { before: '0', after: '250500000' },
  };
  const record = buildMintAuditRecord({
    cluster: 'devnet',
    rpcUrl: 'https://rpc.example.com/?api-key=SUPER_SECRET',
    plan,
    result,
    now: () => now,
  });
  const serialized = JSON.stringify(record);
  assert.doesNotMatch(serialized, /SUPER_SECRET|rpc\.example\.com/i);
  assert.equal(record.rpc.custom, true);

  const file = writeMintAuditLog({
    auditDir: path.join(dir, 'logs'),
    record,
    now: () => now,
    randomHex: () => 'abc123',
  });

  assert.match(path.basename(file), /^mint-more-2026-12-05T08-15-30-123Z-abc123\.json$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.tool, 'mint-more');
  assert.equal(written.supply.after, '100250500000');
  assert.equal(written.amount.raw, '250500000');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /SUPER_SECRET/);
});

test('the mint-more CLI prints help and version without requiring targets', () => {
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../scripts/mint-more.js',
  );

  const help = execFileSync(process.execPath, [script, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /Usage:/);
  assert.match(help, /--state/);
  assert.match(help, /--mint/);
  assert.match(help, /--max-supply/);
  assert.match(help, /--confirm/);
  assert.match(help, /I_MEAN_MAINNET/);

  const version = execFileSync(process.execPath, [script, '--version'], {
    encoding: 'utf8',
  });
  assert.match(version.trim(), /^\d+\.\d+\.\d+/);
});

test('the mint-more CLI redacts RPC credentials from error output', () => {
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../scripts/mint-more.js',
  );
  const mint = Keypair.generate().publicKey.toBase58();
  const to = Keypair.generate().publicKey.toBase58();

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          script,
          '--mint',
          mint,
          '--to',
          to,
          '--amount',
          '1',
          '--rpc',
          'https://user:SUPER_SECRET@rpc.example.com/path',
          '--devnet',
        ],
        { encoding: 'utf8' },
      ),
    (error) => {
      assert.match(error.stderr, /ERROR:/);
      assert.doesNotMatch(error.stderr, /SUPER_SECRET/);
      return true;
    },
  );
});

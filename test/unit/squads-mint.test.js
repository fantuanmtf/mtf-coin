import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PROGRAM_ID as SQUADS_PROGRAM_ID, getVaultPda } from '@sqds/multisig';
import {
  TOKEN_PROGRAM_ID,
  createMintToInstruction,
} from '@solana/spl-token';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from '@solana/web3.js';

import {
  assertMintAuthorityVault,
  assertProposalApprovable,
  assertProposalExecutable,
  assertSquadsMember,
  assertVaultPda,
  buildMintTransactionMessage,
  buildPlanAuditRecord,
  buildProposalAuditRecord,
  buildSquadsAuditRecord,
  buildSquadsMintPlan,
  buildSquadsProposalInstructions,
  decodeMintToVaultTransaction,
  parseSquadsMintArgs,
  proposalApprovals,
  proposalStatusKind,
  readTokenAccountOrNull,
  resolveSquadsMintOptions,
  sendTransaction,
  writeSquadsAuditLog,
} from '../../src/squads-mint.js';
import { deriveAssociatedTokenAddress } from '../../src/token-accounts.js';

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../scripts/squads-mint.js',
);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-squads-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeKeypair(dir, keypair, name = 'member.json', mode = 0o600) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${JSON.stringify(Array.from(keypair.secretKey))}\n`, {
    mode,
  });
  fs.chmodSync(file, mode);
  return file;
}

function fixture() {
  const multisigPda = Keypair.generate().publicKey;
  const [vaultPda] = getVaultPda({ multisigPda, index: 0 });
  const members = [
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
  ];
  const member = members[0];
  const mint = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const transactionIndex = 5n;
  return {
    multisigPda,
    vaultPda,
    members,
    member,
    mint,
    recipient,
    transactionIndex,
    multisigInfo: {
      threshold: 2,
      transactionIndex,
      members: members.map((key) => ({ key, permissions: {} })),
    },
    mintInfo: {
      decimals: 6,
      supply: 100_000_000_000n,
      mintAuthority: vaultPda,
      freezeAuthority: null,
    },
  };
}

function planArgs(f) {
  return {
    multisigPda: f.multisigPda,
    multisigInfo: f.multisigInfo,
    vaultIndex: 0,
    vaultPda: f.vaultPda,
    mint: f.mint,
    mintInfo: f.mintInfo,
    recipient: f.recipient,
    amount: '250.5',
    expectedDecimals: 6,
    maxSupply: null,
    destinationAccount: null,
    member: f.member,
  };
}

function makePlan(f = fixture()) {
  return { f, plan: buildSquadsMintPlan(planArgs(f)) };
}

function fakeMintToTransaction({
  f,
  amount = 250_500_000n,
  authority = f.vaultPda,
  destination = null,
  programId = TOKEN_PROGRAM_ID,
  instructions = null,
  lookups = [],
} = {}) {
  const destinationKey =
    destination ??
    new PublicKey('5YyuA28wfPxZcYPvS8u28qkP6rR4xXB85pRmLm933aTR');
  const data = Uint8Array.from(
    createMintToInstruction(
      f.mint,
      destinationKey,
      authority,
      amount,
    ).data,
  );
  const message = {
    numSigners: 1,
    numWritableSigners: 1,
    numWritableNonSigners: 2,
    accountKeys: [authority, f.mint, destinationKey, programId],
    instructions:
      instructions ??
      [
        {
          programIdIndex: 3,
          accountIndexes: Uint8Array.from([1, 2, 0]),
          data,
        },
      ],
    addressTableLookups: lookups,
  };
  return {
    multisig: f.multisigPda,
    index: 6n,
    vaultIndex: 0,
    message,
  };
}

test('parseSquadsMintArgs accepts propose, approve, execute, and status', () => {
  const f = fixture();
  const propose = parseSquadsMintArgs([
    'node',
    'script',
    'propose',
    '--multisig',
    f.multisigPda.toBase58(),
    '--vault',
    f.vaultPda.toBase58(),
    '--vault-index',
    '0',
    '--mint',
    f.mint.toBase58(),
    '--to',
    f.recipient.toBase58(),
    '--amount',
    '250.5',
    '--max-supply',
    '1000',
    '--keypair',
    'member.json',
    '--payer',
    'payer.json',
    '--rpc',
    'https://api.devnet.solana.com',
    '--devnet',
    '--memo',
    'inflation',
    '--confirm',
  ]);

  assert.equal(propose.action, 'propose');
  assert.equal(propose.multisig, f.multisigPda.toBase58());
  assert.equal(propose.vault, f.vaultPda.toBase58());
  assert.equal(propose.mint, f.mint.toBase58());
  assert.equal(propose.to, f.recipient.toBase58());
  assert.equal(propose.amount, '250.5');
  assert.equal(propose.maxSupply, '1000');
  assert.deepEqual(propose.keypairs, ['member.json']);
  assert.equal(propose.payer, 'payer.json');
  assert.equal(propose.cluster, 'devnet');
  assert.equal(propose.confirm, true);
  assert.equal(propose.memo, 'inflation');

  const approve = parseSquadsMintArgs([
    'node',
    'script',
    'approve',
    '--multisig',
    f.multisigPda.toBase58(),
    '--transaction-index',
    '7',
    '--keypair',
    'a.json',
    '--keypair',
    'b.json',
    '--confirm',
  ]);
  assert.equal(approve.action, 'approve');
  assert.equal(approve.transactionIndex, 7n);
  assert.deepEqual(approve.keypairs, ['a.json', 'b.json']);

  const execute = parseSquadsMintArgs([
    'node',
    'script',
    'execute',
    '--multisig',
    f.multisigPda.toBase58(),
    '--transaction-index',
    '7',
    '--keypair',
    'a.json',
    '--confirm',
  ]);
  assert.equal(execute.action, 'execute');
  assert.equal(execute.transactionIndex, 7n);

  const status = parseSquadsMintArgs([
    'node',
    'script',
    'status',
    '--multisig',
    f.multisigPda.toBase58(),
    '--mint',
    f.mint.toBase58(),
    '--to',
    f.recipient.toBase58(),
    '--transaction-index',
    '7',
  ]);
  assert.equal(status.action, 'status');
  assert.equal(status.transactionIndex, 7n);
});

test('parseSquadsMintArgs rejects missing targets and unsafe flags', () => {
  const f = fixture();
  const base = ['node', 'script'];

  assert.throws(
    () => parseSquadsMintArgs([...base, '--multisig', f.multisigPda.toBase58()]),
    /command is required/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([...base, 'burn', '--multisig', f.multisigPda.toBase58()]),
    /unknown command/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([...base, 'status', '--mint', f.mint.toBase58()]),
    /--multisig/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([...base, 'status', '--multisig', f.multisigPda.toBase58(), '--keypair', 'a.json']),
    /read-only/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([
      ...base,
      'propose',
      '--multisig',
      f.multisigPda.toBase58(),
      '--mint',
      f.mint.toBase58(),
      '--amount',
      '1',
      '--keypair',
      'a.json',
    ]),
    /--to/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([
      ...base,
      'propose',
      '--multisig',
      f.multisigPda.toBase58(),
      '--mint',
      f.mint.toBase58(),
      '--to',
      f.recipient.toBase58(),
      '--amount',
      '1',
      '--keypair',
      'a.json',
      '--keypair',
      'b.json',
    ]),
    /exactly one --keypair/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([
      ...base,
      'approve',
      '--multisig',
      f.multisigPda.toBase58(),
      '--transaction-index',
      '7',
      '--keypair',
      'a.json',
    ]),
    /--confirm/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([
      ...base,
      'execute',
      '--multisig',
      f.multisigPda.toBase58(),
      '--keypair',
      'a.json',
      '--confirm',
    ]),
    /transaction-index/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([
      ...base,
      'status',
      '--multisig',
      f.multisigPda.toBase58(),
      '--amount',
      '1',
    ]),
    /only valid for propose/i,
  );
  assert.throws(
    () => parseSquadsMintArgs([
      ...base,
      'status',
      '--multisig',
      f.multisigPda.toBase58(),
      '--devnet',
      '--mainnet',
    ]),
    /conflicting cluster flags/i,
  );
});

test('resolveSquadsMintOptions enforces mainnet confirmation and key permissions', (t) => {
  const dir = tempDir(t);
  const f = fixture();
  const member = Keypair.generate();
  const keypairPath = writeKeypair(dir, member);
  const base = [
    'node',
    'script',
    'propose',
    '--multisig',
    f.multisigPda.toBase58(),
    '--mint',
    f.mint.toBase58(),
    '--to',
    f.recipient.toBase58(),
    '--amount',
    '1',
    '--keypair',
    keypairPath,
    '--mainnet',
    '--confirm',
  ];

  assert.throws(
    () => resolveSquadsMintOptions({ argv: base, env: {}, cwd: dir }),
    /I_MEAN_MAINNET/,
  );

  const options = resolveSquadsMintOptions({
    argv: base,
    env: { I_MEAN_MAINNET: 'yes' },
    cwd: dir,
  });
  assert.equal(options.cluster, 'mainnet-beta');
  assert.equal(options.confirm, true);
  assert.equal(options.keypairs.length, 1);
  assert.equal(options.payer.keypair.publicKey.toBase58(), member.publicKey.toBase58());

  const status = resolveSquadsMintOptions({
    argv: [
      'node',
      'script',
      'status',
      '--multisig',
      f.multisigPda.toBase58(),
      '--mainnet',
    ],
    env: {},
    cwd: dir,
  });
  assert.equal(status.cluster, 'mainnet-beta');
  assert.equal(status.action, 'status');

  const loosePath = writeKeypair(dir, Keypair.generate(), 'loose.json', 0o644);
  assert.throws(
    () =>
      resolveSquadsMintOptions({
        argv: [
          'node',
          'script',
          'approve',
          '--multisig',
          f.multisigPda.toBase58(),
          '--transaction-index',
          '7',
          '--keypair',
          loosePath,
          '--confirm',
        ],
        env: {},
        cwd: dir,
      }),
    /readable by group\/others/i,
  );
});

test('resolveSquadsMintOptions rejects credentialed RPC URLs', () => {
  const f = fixture();
  assert.throws(
    () =>
      resolveSquadsMintOptions({
        argv: [
          'node',
          'script',
          'status',
          '--multisig',
          f.multisigPda.toBase58(),
          '--rpc',
          'https://user:SUPER_SECRET@rpc.example.com/path',
        ],
        env: {},
        cwd: process.cwd(),
      }),
    /credentials/i,
  );
});

test('assertVaultPda derives the Squads vault and rejects a mismatch', () => {
  const f = fixture();
  assert.equal(
    assertVaultPda({ multisigPda: f.multisigPda, vaultIndex: 0 }).toBase58(),
    f.vaultPda.toBase58(),
  );
  assert.equal(PublicKey.isOnCurve(f.vaultPda.toBytes()), false);
  assert.throws(
    () =>
      assertVaultPda({
        multisigPda: f.multisigPda,
        vaultPda: Keypair.generate().publicKey.toBase58(),
        vaultIndex: 0,
      }),
    /vault mismatch/i,
  );
});

test('buildSquadsMintPlan builds exact amounts and rejects unsafe inputs', () => {
  const f = fixture();
  const plan = buildSquadsMintPlan(planArgs(f));

  assert.equal(plan.multisigPda, f.multisigPda.toBase58());
  assert.equal(plan.vaultPda, f.vaultPda.toBase58());
  assert.equal(plan.mint, f.mint.toBase58());
  assert.equal(plan.decimals, 6);
  assert.equal(plan.amountUi, '250.5');
  assert.equal(plan.rawAmount, 250_500_000n);
  assert.equal(plan.supplyBefore, 100_000_000_000n);
  assert.equal(plan.supplyAfter, 100_250_500_000n);
  assert.equal(plan.transactionIndex, 6n);
  assert.equal(
    plan.destination,
    deriveAssociatedTokenAddress({ mint: f.mint, owner: f.recipient }).toBase58(),
  );
  assert.match(plan.proposalPda, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

  assert.throws(
    () =>
      buildSquadsMintPlan({
        ...planArgs(f),
        member: Keypair.generate().publicKey,
      }),
    /not a member/i,
  );
  assert.throws(
    () =>
      buildSquadsMintPlan({
        ...planArgs(f),
        mintInfo: { ...f.mintInfo, mintAuthority: Keypair.generate().publicKey },
      }),
    /mint authority/i,
  );
  assert.throws(
    () =>
      buildSquadsMintPlan({
        ...planArgs(f),
        expectedDecimals: 9,
      }),
    /decimals mismatch/i,
  );
  assert.throws(
    () =>
      buildSquadsMintPlan({
        ...planArgs(f),
        amount: '1',
        maxSupply: '100000',
      }),
    /max supply/i,
  );
  assert.throws(
    () =>
      buildSquadsMintPlan({
        ...planArgs(f),
        amount: '1',
        destinationAccount: {
          mint: Keypair.generate().publicKey.toBase58(),
          owner: f.recipient.toBase58(),
          amount: 0n,
        },
      }),
    /belongs to mint/i,
  );
});

test('buildMintTransactionMessage creates one SPL mintTo instruction', () => {
  const f = fixture();
  const message = buildMintTransactionMessage({
    mint: f.mint.toBase58(),
    destination: Keypair.generate().publicKey.toBase58(),
    vaultPda: f.vaultPda.toBase58(),
    amount: 250_500_000n,
    recentBlockhash: '11111111111111111111111111111111',
  });
  const compiled = message.compileToV0Message();

  assert.equal(compiled.compiledInstructions.length, 1);
  const instruction = compiled.compiledInstructions[0];
  assert.equal(
    compiled.staticAccountKeys[instruction.programIdIndex].toBase58(),
    TOKEN_PROGRAM_ID.toBase58(),
  );
  assert.equal(instruction.data.length, 9);
  assert.equal(instruction.data[0], 7);
  assert.equal(
    Buffer.from(instruction.data).readBigUInt64LE(1),
    250_500_000n,
  );
});

test('buildSquadsProposalInstructions targets the Squads program', () => {
  const { f, plan } = makePlan();
  const result = buildSquadsProposalInstructions({
    plan,
    member: Keypair.generate(),
    payer: Keypair.generate(),
    recentBlockhash: '11111111111111111111111111111111',
    memo: 'test',
  });

  assert.equal(result.createVaultTransaction.programId.toBase58(), SQUADS_PROGRAM_ID.toBase58());
  assert.equal(result.createProposal.programId.toBase58(), SQUADS_PROGRAM_ID.toBase58());
  assert.ok(result.innerMessage instanceof Object);
});

test('decodeMintToVaultTransaction parses the exact mint, destination, and amount', () => {
  const f = fixture();
  const transaction = fakeMintToTransaction({ f });
  const decoded = decodeMintToVaultTransaction({
    vaultTransaction: transaction,
    multisigPda: f.multisigPda,
    vaultPda: f.vaultPda,
    vaultIndex: 0,
  });

  assert.equal(decoded.mint, f.mint.toBase58());
  assert.equal(decoded.destination, transaction.message.accountKeys[2].toBase58());
  assert.equal(decoded.authority, f.vaultPda.toBase58());
  assert.equal(decoded.amount, 250_500_000n);

  assert.throws(
    () =>
      decodeMintToVaultTransaction({
        vaultTransaction: fakeMintToTransaction({
          f,
          authority: Keypair.generate().publicKey,
        }),
        multisigPda: f.multisigPda,
        vaultPda: f.vaultPda,
        vaultIndex: 0,
      }),
    /mint authority/i,
  );
  assert.throws(
    () =>
      decodeMintToVaultTransaction({
        vaultTransaction: fakeMintToTransaction({
          f,
          programId: Keypair.generate().publicKey,
        }),
        multisigPda: f.multisigPda,
        vaultPda: f.vaultPda,
        vaultIndex: 0,
      }),
    /expected SPL Token/i,
  );
  assert.throws(
    () =>
      decodeMintToVaultTransaction({
        vaultTransaction: fakeMintToTransaction({
          f,
          instructions: [],
        }),
        multisigPda: f.multisigPda,
        vaultPda: f.vaultPda,
        vaultIndex: 0,
      }),
    /exactly one/i,
  );
  assert.throws(
    () =>
      decodeMintToVaultTransaction({
        vaultTransaction: fakeMintToTransaction({
          f,
          lookups: [{ accountKey: f.mint }],
        }),
        multisigPda: f.multisigPda,
        vaultPda: f.vaultPda,
        vaultIndex: 0,
      }),
    /lookup tables/i,
  );
});

test('proposal helpers enforce membership, status, and duplicate approvals', () => {
  const f = fixture();
  const proposal = {
    status: { __kind: 'Active' },
    approved: [f.members[1]],
  };

  assert.equal(proposalStatusKind(proposal), 'Active');
  assert.deepEqual(proposalApprovals(proposal), [f.members[1].toBase58()]);
  assert.equal(
    assertProposalApprovable({
      proposal,
      member: f.members[0],
      members: f.members,
    }),
    'Active',
  );
  assert.throws(
    () =>
      assertProposalApprovable({
        proposal,
        member: f.members[1],
        members: f.members,
      }),
    /already approved/i,
  );
  assert.throws(
    () =>
      assertProposalApprovable({
        proposal,
        member: Keypair.generate().publicKey,
        members: f.members,
      }),
    /not a member/i,
  );
  assert.throws(
    () =>
      assertProposalApprovable({
        proposal: { status: { __kind: 'Executed' }, approved: [] },
        member: f.members[0],
        members: f.members,
      }),
    /cannot be approved/i,
  );

  assert.throws(
    () =>
      assertProposalExecutable({
        proposal: { status: { __kind: 'Active' }, approved: [] },
      }),
    /not Approved/i,
  );
  assert.throws(
    () =>
      assertProposalExecutable({
        proposal: { status: { __kind: 'Executed' }, approved: [] },
      }),
    /already been executed/i,
  );
  assert.equal(
    assertProposalExecutable({
      proposal: { status: { __kind: 'Approved' }, approved: [] },
    }),
    'Approved',
  );
});

test('assertSquadsMember and assertMintAuthorityVault normalize key objects', () => {
  const f = fixture();
  assert.equal(
    assertSquadsMember({
      member: f.member.toBase58(),
      members: f.multisigInfo.members,
    }),
    f.member.toBase58(),
  );
  assert.equal(
    assertSquadsMember({
      member: { publicKey: f.member },
      members: f.multisigInfo.members,
    }),
    f.member.toBase58(),
  );
  assert.equal(
    assertMintAuthorityVault({
      mintInfo: f.mintInfo,
      vaultPda: f.vaultPda,
      expectedDecimals: 6,
    }),
    6,
  );
  assert.throws(
    () =>
      assertMintAuthorityVault({
        mintInfo: { ...f.mintInfo, mintAuthority: null },
        vaultPda: f.vaultPda,
      }),
    /revoked/i,
  );
});

test('audit records redact the RPC URL and write mode-0600 JSON', (t) => {
  const { f, plan } = makePlan();
  const now = new Date('2026-12-05T09:00:00.123Z');
  const record = buildPlanAuditRecord({
    action: 'propose',
    cluster: 'devnet',
    rpcUrl: 'https://rpc.example.com/?api-key=SUPER_SECRET',
    plan,
    result: {
      supplyAfter: plan.supplyAfter,
      signatures: { propose: 'signature' },
      proposalStatus: 'Active',
      approvals: [],
    },
    now: () => now,
  });

  assert.equal(record.rpc.custom, true);
  assert.doesNotMatch(JSON.stringify(record), /SUPER_SECRET|rpc\.example\.com/i);
  assert.equal(record.action, 'propose');
  assert.equal(record.supply.before, '100000000000');
  assert.equal(record.supply.after, '100250500000');
  assert.equal(record.amount.raw, '250500000');
  assert.equal(record.transactionIndex, '6');

  const dir = tempDir(t);
  const file = writeSquadsAuditLog({
    auditDir: path.join(dir, 'logs'),
    record,
    now: () => now,
    randomHex: () => 'abc123',
  });
  assert.match(path.basename(file), /^squads-mint-2026-12-05T09-00-00-123Z-abc123\.json$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.tool, 'squads-mint');
  assert.equal(written.status, 'success');
});

test('proposal audit records use the decoded on-chain amount', () => {
  const f = fixture();
  const proposalState = {
    multisigPda: f.multisigPda.toBase58(),
    vaultPda: f.vaultPda.toBase58(),
    vaultIndex: 0,
    transactionIndex: 6n,
    proposalPda: Keypair.generate().publicKey.toBase58(),
    mint: f.mint.toBase58(),
    decimals: 6,
    destination: Keypair.generate().publicKey.toBase58(),
    destinationOwner: f.recipient.toBase58(),
    mintTo: { amount: 250_500_000n },
    supplyBefore: 100_000_000_000n,
    status: 'Approved',
    approvals: [f.members[0].toBase58(), f.members[1].toBase58()],
    threshold: 2,
  };
  const record = buildProposalAuditRecord({
    action: 'execute',
    cluster: 'devnet',
    rpcUrl: 'https://api.devnet.solana.com',
    proposalState,
    result: { supplyAfter: 100_250_500_000n, signatures: { execute: 'sig' } },
  });

  assert.equal(record.amount.ui, '250.5');
  assert.equal(record.amount.raw, '250500000');
  assert.equal(record.supply.delta, '250500000');
  assert.equal(record.proposalStatus, 'Approved');
  assert.equal(record.approvals.length, 2);
});

test('buildSquadsAuditRecord rejects status-only audit actions', () => {
  const f = fixture();
  assert.throws(
    () =>
      buildSquadsAuditRecord({
        action: 'status',
        cluster: 'devnet',
        rpcUrl: 'https://api.devnet.solana.com',
        multisigPda: f.multisigPda.toBase58(),
        vaultPda: f.vaultPda.toBase58(),
      }),
    /unsupported audit action/i,
  );
});

test('readTokenAccountOrNull returns null for a missing account', async () => {
  const connection = {
    async getAccountInfo() {
      return null;
    },
  };
  assert.equal(
    await readTokenAccountOrNull(
      connection,
      Keypair.generate().publicKey.toBase58(),
    ),
    null,
  );
});

test('sendTransaction signs, sends, and polls over HTTP only', async () => {
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const rawTransactions = [];
  let polled = 0;
  const connection = {
    async getLatestBlockhash() {
      return {
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 100,
      };
    },
    async sendRawTransaction(raw) {
      rawTransactions.push(raw);
      return 'signature-1';
    },
    async getSignatureStatuses() {
      polled += 1;
      return {
        value: [{ err: null, confirmationStatus: 'confirmed' }],
      };
    },
    async getBlockHeight() {
      return 1;
    },
  };

  const signature = await sendTransaction({
    connection,
    payer,
    instructions: [
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: recipient,
        lamports: 1,
      }),
    ],
    label: 'unit transfer',
  });

  assert.equal(signature, 'signature-1');
  assert.equal(rawTransactions.length, 1);
  assert.equal(polled, 1);
});

test('sendTransaction refuses an instruction without every required signer', async () => {
  const payer = Keypair.generate();
  const stranger = Keypair.generate().publicKey;
  const connection = {
    async getLatestBlockhash() {
      throw new Error('must not be called');
    },
  };

  await assert.rejects(
    sendTransaction({
      connection,
      payer,
      instructions: [
        new TransactionInstruction({
          programId: SystemProgram.programId,
          keys: [{ pubkey: stranger, isSigner: true, isWritable: false }],
          data: Buffer.from([]),
        }),
      ],
      label: 'missing signer',
    }),
    /missing signer/i,
  );
});

test('the squads-mint CLI prints help, version, and redacts RPC secrets', () => {
  const help = execFileSync(process.execPath, [SCRIPT, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /status/);
  assert.match(help, /propose/);
  assert.match(help, /approve/);
  assert.match(help, /execute/);
  assert.match(help, /I_MEAN_MAINNET/);
  assert.match(help, /mode 0600/);

  const version = execFileSync(process.execPath, [SCRIPT, '--version'], {
    encoding: 'utf8',
  });
  assert.match(version.trim(), /^\d+\.\d+\.\d+/);

  const f = fixture();
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          SCRIPT,
          'status',
          '--multisig',
          f.multisigPda.toBase58(),
          '--rpc',
          'https://user:SUPER_SECRET@rpc.example.com/path',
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

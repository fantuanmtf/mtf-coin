import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AccountLayout,
  AccountState,
  AuthorityType,
  createApproveInstruction,
  createAssociatedTokenAccountInstruction,
  createCloseAccountInstruction,
  createFreezeAccountInstruction,
  createMintToInstruction,
  createRevokeInstruction,
  createSetAuthorityInstruction,
  createThawAccountInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { keypairIdentity, publicKey } from '@metaplex-foundation/umi';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import {
  findMetadataPda,
  mplTokenMetadata,
  updateMetadataAccountV2,
} from '@metaplex-foundation/mpl-token-metadata';

import { createBankrunChain } from '../../src/deploy/bankrun-chain.js';
import { deployToken } from '../../src/deploy/engine.js';
import { toWeb3Instruction } from '../../src/metaplex.js';
import { createStateStore } from '../../src/state.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LOCAL_DIR = path.join(ROOT, '.local');
const PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const METADATA_SHA256 = 'b'.repeat(64);
const METADATA_URI = 'https://example.com/mtf-security.json';
const IMAGE_URI = 'https://example.com/mtf-security.png';

// solana-bankrun reads this when it loads the program ELF.
process.env.SBF_OUT_DIR = LOCAL_DIR;
process.env.RUST_LOG ||= 'error';

const hasProgram = fs.existsSync(path.join(LOCAL_DIR, 'mpl_token_metadata.so'));

function uniqueId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function deploySecurityToken({
  context,
  client,
  payer,
  revokeMintAuthority = true,
  revokeFreezeAuthority = true,
  immutableMetadata = false,
}) {
  const recipient = Keypair.generate();
  const updateAuthority = Keypair.generate();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtf-security-'));

  const config = {
    cluster: 'local',
    rpcUrl: 'http://127.0.0.1:8899',
    payer: payer.publicKey.toBase58(),
    recipient: recipient.publicKey.toBase58(),
    updateAuthority: updateAuthority.publicKey.toBase58(),
    keypair: payer,
    decimals: 6,
    supply: '1000000',
    metadataUri: METADATA_URI,
    revokeMintAuthority,
    revokeFreezeAuthority,
    immutableMetadata,
    token: {
      name: 'MtF Security Token',
      symbol: 'MTFS',
      description: 'Local security test token. No value.',
      image: IMAGE_URI,
    },
  };

  const store = createStateStore({
    stateDir,
    now: () => new Date('2026-12-04T00:00:00.000Z'),
  });
  const chain = createBankrunChain({ client, payer, context });
  const { state } = await deployToken({
    config,
    chain,
    store,
    metadataSha256: METADATA_SHA256,
    deploymentId: uniqueId('security'),
    logger: { info() {} },
  });

  return {
    state,
    config,
    chain,
    recipient,
    updateAuthority,
    cleanup: () => fs.rmSync(stateDir, { recursive: true, force: true }),
  };
}

async function sendInstructions({
  client,
  payer,
  context,
  instructions,
  signers = [],
}) {
  const transaction = new Transaction();
  const latest = await client.getLatestBlockhash();
  transaction.recentBlockhash = latest ? latest[0] : context.lastBlockhash;
  transaction.feePayer = payer.publicKey;
  transaction.add(...instructions);

  const byPubkey = new Map([
    [payer.publicKey.toBase58(), payer],
    ...signers.map((signer) => [signer.publicKey.toBase58(), signer]),
  ]);
  const required = new Set([payer.publicKey.toBase58()]);
  for (const instruction of instructions) {
    for (const key of instruction.keys) {
      if (key.isSigner) {
        required.add(key.pubkey.toBase58());
      }
    }
  }

  transaction.sign(
    ...[...required]
      .map((address) => byPubkey.get(address))
      .filter((signer) => signer !== undefined),
  );

  try {
    const result = await client.tryProcessTransaction(transaction);
    return {
      ok: !result.result,
      error: result.result ?? null,
      logs: result.meta?.logMessages ?? [],
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      logs: [],
    };
  }
}

async function getTokenState(client, address) {
  const account = await client.getAccount(new PublicKey(address));
  assert.ok(account, `token account ${address} was not found`);
  const data = AccountLayout.decode(account.data);
  return {
    mint: data.mint.toBase58(),
    owner: data.owner.toBase58(),
    amount: data.amount,
    state: data.state,
  };
}

function buildMetadataUpdate({ mint, signer, uri }) {
  const umi = createUmi('http://127.0.0.1:8899').use(mplTokenMetadata());
  umi.use(keypairIdentity(umi.eddsa.createKeypairFromSecretKey(signer.secretKey)));

  const [metadataPda] = findMetadataPda(umi, {
    mint: publicKey(mint),
  });
  const builder = updateMetadataAccountV2(umi, {
    metadata: metadataPda,
    updateAuthority: umi.identity,
    data: {
      name: 'MtF Security Token',
      symbol: 'MTFS',
      uri,
      sellerFeeBasisPoints: 0,
      creators: null,
      collection: null,
      uses: null,
    },
  });

  return builder.getInstructions().map(toWeb3Instruction);
}

function assertFailure(result, message) {
  assert.equal(result.ok, false, `${message}: ${JSON.stringify(result)}`);
  assert.ok(result.error, `${message}: expected an error`);
}

test(
  'security: revoked authorities cannot mint, freeze, transfer, close, or update metadata',
  { skip: hasProgram ? false : 'run npm run fetch:mpl first' },
  async (t) => {
    const { start } = await import('solana-bankrun');
    const context = await start(
      [{ name: 'mpl_token_metadata', programId: PROGRAM_ID }],
      [],
    );
    const client = context.banksClient;
    const payer = context.payer;

    await t.test('revoked mint authority cannot mint', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const before = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(before.mintAuthority, null);

      const attacker = Keypair.generate();
      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createMintToInstruction(
            new PublicKey(token.state.mint),
            new PublicKey(token.state.tokenAccount),
            attacker.publicKey,
            1n,
          ),
        ],
        signers: [attacker],
      });
      assertFailure(result, 'mintTo after revocation');

      const after = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(after.supply, before.supply);
      assert.equal(after.mintAuthority, null);
    });

    await t.test('retained mint authority can mint (positive control)', async (t) => {
      const token = await deploySecurityToken({
        context,
        client,
        payer,
        revokeMintAuthority: false,
      });
      t.after(token.cleanup);

      const before = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(
        before.mintAuthority,
        token.recipient.publicKey.toBase58(),
      );

      await token.chain.mintTo({
        mint: token.state.mint,
        tokenAccount: token.state.tokenAccount,
        authority: token.recipient,
        amount: 1_000_000n,
      });

      const after = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(after.supply, before.supply + 1_000_000n);
    });

    await t.test('revoked freeze authority cannot freeze', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const mint = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(mint.freezeAuthority, null);

      const attacker = Keypair.generate();
      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createFreezeAccountInstruction(
            new PublicKey(token.state.tokenAccount),
            new PublicKey(token.state.mint),
            attacker.publicKey,
          ),
        ],
        signers: [attacker],
      });
      assertFailure(result, 'freeze after revocation');

      const account = await getTokenState(client, token.state.tokenAccount);
      assert.equal(account.state, AccountState.Initialized);
    });

    await t.test('retained freeze authority can freeze and thaw (positive control)', async (t) => {
      const token = await deploySecurityToken({
        context,
        client,
        payer,
        revokeFreezeAuthority: false,
      });
      t.after(token.cleanup);

      const mint = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(
        mint.freezeAuthority,
        token.recipient.publicKey.toBase58(),
      );

      const freeze = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createFreezeAccountInstruction(
            new PublicKey(token.state.tokenAccount),
            new PublicKey(token.state.mint),
            token.recipient.publicKey,
          ),
        ],
        signers: [token.recipient],
      });
      assert.equal(freeze.ok, true, JSON.stringify(freeze));
      assert.equal(
        (await getTokenState(client, token.state.tokenAccount)).state,
        AccountState.Frozen,
      );

      const thaw = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createThawAccountInstruction(
            new PublicKey(token.state.tokenAccount),
            new PublicKey(token.state.mint),
            token.recipient.publicKey,
          ),
        ],
        signers: [token.recipient],
      });
      assert.equal(thaw.ok, true, JSON.stringify(thaw));
      assert.equal(
        (await getTokenState(client, token.state.tokenAccount)).state,
        AccountState.Initialized,
      );
    });

    await t.test('revoked authorities cannot be re-enabled', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const attacker = Keypair.generate();
      for (const authorityType of [
        AuthorityType.MintTokens,
        AuthorityType.FreezeAccount,
      ]) {
        const result = await sendInstructions({
          client,
          payer,
          context,
          instructions: [
            createSetAuthorityInstruction(
              new PublicKey(token.state.mint),
              attacker.publicKey,
              authorityType,
              attacker.publicKey,
            ),
          ],
          signers: [attacker],
        });
        assertFailure(result, `setAuthority(${authorityType}) after revocation`);
      }

      const mint = await token.chain.getMint({ mint: token.state.mint });
      assert.equal(mint.mintAuthority, null);
      assert.equal(mint.freezeAuthority, null);
    });

    await t.test('unauthorized transfer cannot move tokens', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const attacker = Keypair.generate();
      const destination = getAssociatedTokenAddressSync(
        new PublicKey(token.state.mint),
        attacker.publicKey,
      );
      const createDestination = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createAssociatedTokenAccountInstruction(
            payer.publicKey,
            destination,
            attacker.publicKey,
            new PublicKey(token.state.mint),
          ),
        ],
      });
      assert.equal(createDestination.ok, true, JSON.stringify(createDestination));

      const before = await getTokenState(client, token.state.tokenAccount);
      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createTransferInstruction(
            new PublicKey(token.state.tokenAccount),
            destination,
            attacker.publicKey,
            1n,
          ),
        ],
        signers: [attacker],
      });
      assertFailure(result, 'transfer without owner signature');

      const after = await getTokenState(client, token.state.tokenAccount);
      assert.equal(after.amount, before.amount);
      assert.equal(
        (await getTokenState(client, destination.toBase58())).amount,
        0n,
      );
    });

    await t.test('owner can transfer (positive control)', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const destinationOwner = Keypair.generate();
      const destination = getAssociatedTokenAddressSync(
        new PublicKey(token.state.mint),
        destinationOwner.publicKey,
      );
      const createDestination = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createAssociatedTokenAccountInstruction(
            payer.publicKey,
            destination,
            destinationOwner.publicKey,
            new PublicKey(token.state.mint),
          ),
        ],
      });
      assert.equal(createDestination.ok, true, JSON.stringify(createDestination));

      const before = await getTokenState(client, token.state.tokenAccount);
      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createTransferInstruction(
            new PublicKey(token.state.tokenAccount),
            destination,
            token.recipient.publicKey,
            1_000_000n,
          ),
        ],
        signers: [token.recipient],
      });
      assert.equal(result.ok, true, JSON.stringify(result));

      const after = await getTokenState(client, token.state.tokenAccount);
      assert.equal(after.amount, before.amount - 1_000_000n);
      assert.equal(
        (await getTokenState(client, destination.toBase58())).amount,
        1_000_000n,
      );
    });

    await t.test('unauthorized close fails, and owner cannot close a funded account', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const attacker = Keypair.generate();
      const unauthorized = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createCloseAccountInstruction(
            new PublicKey(token.state.tokenAccount),
            attacker.publicKey,
            attacker.publicKey,
          ),
        ],
        signers: [attacker],
      });
      assertFailure(unauthorized, 'close without owner signature');
      assert.ok(await getTokenState(client, token.state.tokenAccount));

      const funded = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createCloseAccountInstruction(
            new PublicKey(token.state.tokenAccount),
            token.recipient.publicKey,
            token.recipient.publicKey,
          ),
        ],
        signers: [token.recipient],
      });
      assertFailure(funded, 'close a funded token account');
      assert.ok(await getTokenState(client, token.state.tokenAccount));
    });

    await t.test('unauthorized metadata update fails', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const before = await token.chain.getMetadataAccount({
        mint: token.state.mint,
      });
      const attacker = Keypair.generate();
      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: buildMetadataUpdate({
          mint: token.state.mint,
          signer: attacker,
          uri: 'https://evil.example/mtf.json',
        }),
        signers: [attacker],
      });
      assertFailure(result, 'metadata update without update authority');

      const after = await token.chain.getMetadataAccount({
        mint: token.state.mint,
      });
      assert.equal(after.uri, before.uri);
      assert.equal(after.updateAuthority, before.updateAuthority);
    });

    await t.test('update authority can update mutable metadata (positive control)', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const nextUri = 'https://example.com/mtf-security-updated.json';
      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: buildMetadataUpdate({
          mint: token.state.mint,
          signer: token.updateAuthority,
          uri: nextUri,
        }),
        signers: [token.updateAuthority],
      });
      assert.equal(result.ok, true, JSON.stringify(result));

      const metadata = await token.chain.getMetadataAccount({
        mint: token.state.mint,
      });
      assert.equal(metadata.uri, nextUri);
      assert.equal(
        metadata.updateAuthority,
        token.updateAuthority.publicKey.toBase58(),
      );
      assert.equal(metadata.isMutable, true);
    });

    await t.test('immutable metadata rejects even the update authority', async (t) => {
      const token = await deploySecurityToken({
        context,
        client,
        payer,
        immutableMetadata: true,
      });
      t.after(token.cleanup);

      const before = await token.chain.getMetadataAccount({
        mint: token.state.mint,
      });
      assert.equal(before.isMutable, false);

      const result = await sendInstructions({
        client,
        payer,
        context,
        instructions: buildMetadataUpdate({
          mint: token.state.mint,
          signer: token.updateAuthority,
          uri: 'https://example.com/mtf-security-immutable.json',
        }),
        signers: [token.updateAuthority],
      });
      assertFailure(result, 'update immutable metadata');

      const after = await token.chain.getMetadataAccount({
        mint: token.state.mint,
      });
      assert.equal(after.uri, before.uri);
    });

    await t.test('delegate cannot exceed allowance or spend after revocation', async (t) => {
      const token = await deploySecurityToken({ context, client, payer });
      t.after(token.cleanup);

      const delegate = Keypair.generate();
      const destination = getAssociatedTokenAddressSync(
        new PublicKey(token.state.mint),
        delegate.publicKey,
      );
      const createDestination = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createAssociatedTokenAccountInstruction(
            payer.publicKey,
            destination,
            delegate.publicKey,
            new PublicKey(token.state.mint),
          ),
        ],
      });
      assert.equal(createDestination.ok, true, JSON.stringify(createDestination));

      const approve = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createApproveInstruction(
            new PublicKey(token.state.tokenAccount),
            delegate.publicKey,
            token.recipient.publicKey,
            10n,
          ),
        ],
        signers: [token.recipient],
      });
      assert.equal(approve.ok, true, JSON.stringify(approve));

      const spend = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createTransferInstruction(
            new PublicKey(token.state.tokenAccount),
            destination,
            delegate.publicKey,
            5n,
          ),
        ],
        signers: [delegate],
      });
      assert.equal(spend.ok, true, JSON.stringify(spend));

      const tooMuch = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createTransferInstruction(
            new PublicKey(token.state.tokenAccount),
            destination,
            delegate.publicKey,
            6n,
          ),
        ],
        signers: [delegate],
      });
      assertFailure(tooMuch, 'delegate spending above allowance');

      const revoke = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createRevokeInstruction(
            new PublicKey(token.state.tokenAccount),
            token.recipient.publicKey,
          ),
        ],
        signers: [token.recipient],
      });
      assert.equal(revoke.ok, true, JSON.stringify(revoke));

      const afterRevoke = await sendInstructions({
        client,
        payer,
        context,
        instructions: [
          createTransferInstruction(
            new PublicKey(token.state.tokenAccount),
            destination,
            delegate.publicKey,
            1n,
          ),
        ],
        signers: [delegate],
      });
      assertFailure(afterRevoke, 'delegate spending after revocation');

      assert.equal(
        (await getTokenState(client, destination.toBase58())).amount,
        5n,
      );
    });
  },
);

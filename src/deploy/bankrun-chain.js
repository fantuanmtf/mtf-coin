import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from '@solana/web3.js';
import {
  AccountLayout,
  AuthorityType,
  MINT_SIZE,
  MintLayout,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
} from '@solana/spl-token';
import { base58 } from '@metaplex-foundation/umi';
import { getMetadataAccountDataSerializer } from '@metaplex-foundation/mpl-token-metadata';

import {
  METAPLEX_PROGRAM_ID,
  buildMetadataInstructions,
} from '../metaplex.js';
import { deriveAssociatedTokenAddress } from '../token-accounts.js';

function addressOrNull(value) {
  return value ? value.toString() : null;
}

export function createBankrunChain({
  client,
  payer,
  context,
  logger = console,
}) {
  if (!client || !payer) {
    throw new Error('client and payer are required');
  }

  async function send(label, instructions, extraSigners = []) {
    const transaction = new Transaction();
    const latest = await client.getLatestBlockhash();
    transaction.recentBlockhash = latest ? latest[0] : context?.lastBlockhash;
    transaction.feePayer = payer.publicKey;
    transaction.add(...instructions);

    const required = new Set([payer.publicKey.toBase58()]);
    for (const instruction of instructions) {
      for (const key of instruction.keys) {
        if (key.isSigner) {
          required.add(key.pubkey.toBase58());
        }
      }
    }

    const byPubkey = new Map();
    for (const keypair of [payer, ...extraSigners]) {
      byPubkey.set(keypair.publicKey.toBase58(), keypair);
    }
    const signers = [...required]
      .map((pubkey) => byPubkey.get(pubkey))
      .filter((keypair) => keypair !== undefined);
    transaction.sign(...signers);

    const signature = base58.deserialize(
      new Uint8Array(transaction.signatures[0].signature),
    )[0];
    const result = await client.tryProcessTransaction(transaction);
    if (result.result) {
      throw new Error(
        `${label} failed: ${result.result}\n${(result.meta?.logMessages ?? []).join('\n')}`,
      );
    }
    return signature;
  }

  async function getMintInfo({ mint }) {
    const account = await client.getAccount(new PublicKey(mint));
    if (!account) {
      return null;
    }
    const data = MintLayout.decode(account.data);
    return {
      address: mint,
      decimals: data.decimals,
      supply: data.supply,
      mintAuthority: data.mintAuthorityOption
        ? data.mintAuthority.toBase58()
        : null,
      freezeAuthority: data.freezeAuthorityOption
        ? data.freezeAuthority.toBase58()
        : null,
    };
  }

  async function getTokenAccountInfo({ tokenAccount }) {
    const account = await client.getAccount(new PublicKey(tokenAccount));
    if (!account) {
      return null;
    }
    const data = AccountLayout.decode(account.data);
    return {
      address: tokenAccount,
      mint: data.mint.toBase58(),
      owner: data.owner.toBase58(),
      amount: data.amount,
    };
  }

  return {
    getMint: getMintInfo,
    getTokenAccount: getTokenAccountInfo,

    async getMetadataAccount({ mint }) {
      const programId = new PublicKey(METAPLEX_PROGRAM_ID);
      const [metadataPda] = PublicKey.findProgramAddressSync(
        [
          Buffer.from('metadata'),
          programId.toBuffer(),
          new PublicKey(mint).toBuffer(),
        ],
        programId,
      );
      const account = await client.getAccount(metadataPda);
      if (!account) {
        return null;
      }
      const [metadata] = getMetadataAccountDataSerializer().deserialize(
        account.data,
      );
      return {
        address: metadataPda.toBase58(),
        mint: metadata.mint.toString(),
        name: metadata.name,
        symbol: metadata.symbol,
        uri: metadata.uri,
        updateAuthority: metadata.updateAuthority.toString(),
        isMutable: metadata.isMutable,
      };
    },

    async createMint({ decimals, mintAuthority, freezeAuthority, signer }) {
      if (!(signer instanceof Keypair)) {
        throw new Error('createMint requires a web3.js Keypair signer');
      }
      const mint = signer.publicKey;
      const rent = await client.getRent();
      const mintRent = rent.minimumBalance(BigInt(MINT_SIZE));

      const signature = await send(
        'createMint',
        [
          SystemProgram.createAccount({
            fromPubkey: payer.publicKey,
            newAccountPubkey: mint,
            lamports: Number(mintRent),
            space: MINT_SIZE,
            programId: TOKEN_PROGRAM_ID,
          }),
          createInitializeMint2Instruction(
            mint,
            decimals,
            new PublicKey(mintAuthority),
            freezeAuthority ? new PublicKey(freezeAuthority) : null,
          ),
        ],
        [signer],
      );
      logger.info?.(`  mint: ${mint.toBase58()}`);
      return { mint: mint.toBase58(), signature };
    },

    async getOrCreateTokenAccount({ mint, owner }) {
      const mintKey = new PublicKey(mint);
      const ownerKey = new PublicKey(owner);
      const tokenAccount = deriveAssociatedTokenAddress({ mint, owner });
      const existing = await getTokenAccountInfo({
        tokenAccount: tokenAccount.toBase58(),
      });
      if (existing) {
        return {
          tokenAccount: tokenAccount.toBase58(),
          signature: null,
          created: false,
        };
      }

      const signature = await send('createTokenAccount', [
        createAssociatedTokenAccountInstruction(
          payer.publicKey,
          tokenAccount,
          ownerKey,
          mintKey,
        ),
      ]);
      return {
        tokenAccount: tokenAccount.toBase58(),
        signature,
        created: true,
      };
    },

    async mintTo({ mint, tokenAccount, authority, amount }) {
      return send(
        'mintSupply',
        [
          createMintToInstruction(
            new PublicKey(mint),
            new PublicKey(tokenAccount),
            authority.publicKey,
            amount,
          ),
        ],
        [authority],
      );
    },

    async createMetadata({
      payer: metadataPayer,
      mint,
      mintAuthority,
      updateAuthority,
      token,
      isMutable,
    }) {
      const { instructions, metadataPda } = buildMetadataInstructions({
        rpcUrl: 'http://127.0.0.1:8899',
        payer: metadataPayer,
        mint,
        mintAuthority,
        updateAuthority,
        token,
        isMutable,
      });
      const signature = await send('createMetadata', instructions);
      return { metadataPda, signature };
    },

    async setMintAuthority({ mint, currentAuthority, newAuthority }) {
      const info = await getMintInfo({ mint });
      const current = info?.mintAuthority ?? null;
      if (current !== addressOrNull(currentAuthority)) {
        throw new Error(
          `mint authority changed before update: expected ${addressOrNull(currentAuthority)}, got ${current}`,
        );
      }
      if (current !== payer.publicKey.toBase58()) {
        throw new Error(
          `payer ${payer.publicKey.toBase58()} is not the current mint authority ${current}`,
        );
      }

      return send('setMintAuthority', [
        createSetAuthorityInstruction(
          new PublicKey(mint),
          payer.publicKey,
          AuthorityType.MintTokens,
          newAuthority ? new PublicKey(newAuthority) : null,
        ),
      ]);
    },

    async setFreezeAuthority({ mint, currentAuthority, newAuthority }) {
      const info = await getMintInfo({ mint });
      const current = info?.freezeAuthority ?? null;
      if (current !== addressOrNull(currentAuthority)) {
        throw new Error(
          `freeze authority changed before update: expected ${addressOrNull(currentAuthority)}, got ${current}`,
        );
      }
      if (current !== payer.publicKey.toBase58()) {
        throw new Error(
          `payer ${payer.publicKey.toBase58()} is not the current freeze authority ${current}`,
        );
      }

      return send('setFreezeAuthority', [
        createSetAuthorityInstruction(
          new PublicKey(mint),
          payer.publicKey,
          AuthorityType.FreezeAccount,
          newAuthority ? new PublicKey(newAuthority) : null,
        ),
      ]);
    },
  };
}

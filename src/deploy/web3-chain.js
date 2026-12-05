import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  AuthorityType,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  TokenAccountNotFoundError,
  TokenInvalidAccountOwnerError,
  createAssociatedTokenAccountInstruction,
  createInitializeMint2Instruction,
  getAccount,
  getMint,
  mintTo,
  setAuthority,
} from '@solana/spl-token';
import {
  getMetadataAccountDataSerializer,
} from '@metaplex-foundation/mpl-token-metadata';

import {
  METAPLEX_PROGRAM_ID,
  buildMetadataInstructions,
} from '../metaplex.js';
import { assertRpcTransportSecurity } from '../network.js';
import { deriveAssociatedTokenAddress } from '../token-accounts.js';

function addressOrNull(value) {
  return value ? value.toString() : null;
}

function isMissingAccount(error) {
  return (
    error instanceof TokenAccountNotFoundError ||
    error instanceof TokenInvalidAccountOwnerError
  );
}

async function waitForAccount(connection, address, { attempts = 20, delayMs = 250 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const account = await connection.getAccountInfo(address, 'confirmed');
    if (account) return account;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

export function createWeb3Chain({ connection, config, logger = console }) {
  if (!config?.keypair || !config?.rpcUrl) {
    throw new Error('config with keypair and rpcUrl is required');
  }
  assertRpcTransportSecurity(config.rpcUrl);

  const conn = connection || new Connection(config.rpcUrl, 'confirmed');
  const keypair = config.keypair;
  const metadataProgramId = new PublicKey(METAPLEX_PROGRAM_ID);

  async function getMintInfo({ mint }) {
    try {
      const info = await getMint(conn, new PublicKey(mint));
      return {
        address: mint,
        decimals: info.decimals,
        supply: info.supply,
        mintAuthority: addressOrNull(info.mintAuthority),
        freezeAuthority: addressOrNull(info.freezeAuthority),
      };
    } catch (error) {
      if (isMissingAccount(error)) {
        return null;
      }
      throw error;
    }
  }

  async function getTokenAccountInfo({ tokenAccount }) {
    try {
      const info = await getAccount(conn, new PublicKey(tokenAccount));
      return {
        address: tokenAccount,
        mint: info.mint.toBase58(),
        owner: info.owner.toBase58(),
        amount: info.amount,
      };
    } catch (error) {
      if (isMissingAccount(error)) {
        return null;
      }
      throw error;
    }
  }

  return {
    connection: conn,

    getMint: getMintInfo,
    getTokenAccount: getTokenAccountInfo,

    async getMetadataAccount({ mint }) {
      const mintKey = new PublicKey(mint);
      const [metadataPda] = PublicKey.findProgramAddressSync(
        [
          Buffer.from('metadata'),
          metadataProgramId.toBuffer(),
          mintKey.toBuffer(),
        ],
        metadataProgramId,
      );
      const account = await conn.getAccountInfo(metadataPda, 'confirmed');
      if (!account) {
        return null;
      }
      if (!account.owner.equals(metadataProgramId)) {
        throw new Error(
          `metadata account ${metadataPda.toBase58()} is owned by ${account.owner.toBase58()}, expected ${METAPLEX_PROGRAM_ID}`,
        );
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
      const lamports = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
      const transaction = new Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: keypair.publicKey,
          newAccountPubkey: mint,
          space: MINT_SIZE,
          lamports,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(
          mint,
          decimals,
          new PublicKey(mintAuthority),
          freezeAuthority ? new PublicKey(freezeAuthority) : null,
        ),
      );

      const signature = await sendAndConfirmTransaction(
        conn,
        transaction,
        [keypair, signer],
        { commitment: 'confirmed' },
      );
      logger.info?.(`  mint: ${mint.toBase58()}`);
      return { mint: mint.toBase58(), signature };
    },

    async getOrCreateTokenAccount({ mint, owner, payer }) {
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

      const transaction = new Transaction().add(
        createAssociatedTokenAccountInstruction(
          payer.publicKey,
          tokenAccount,
          ownerKey,
          mintKey,
        ),
      );
      const signature = await sendAndConfirmTransaction(
        conn,
        transaction,
        [payer],
        { commitment: 'confirmed' },
      );
      return {
        tokenAccount: tokenAccount.toBase58(),
        signature,
        created: true,
      };
    },

    async mintTo({ mint, tokenAccount, authority, amount }) {
      const signature = await mintTo(
        conn,
        keypair,
        new PublicKey(mint),
        new PublicKey(tokenAccount),
        authority,
        amount,
      );
      return signature;
    },

    async createMetadata({
      payer,
      mint,
      mintAuthority,
      updateAuthority,
      token,
      isMutable,
    }) {
      const { instructions, metadataPda } = buildMetadataInstructions({
        rpcUrl: config.rpcUrl,
        payer,
        mint,
        mintAuthority,
        updateAuthority,
        token,
        isMutable,
      });
      const transaction = new Transaction().add(...instructions);
      const signature = await sendAndConfirmTransaction(
        conn,
        transaction,
        [payer],
        { commitment: 'confirmed' },
      );
      const confirmed = await waitForAccount(
        conn,
        new PublicKey(metadataPda),
      );
      if (!confirmed) {
        throw new Error(
          `metadata account ${metadataPda} was not confirmed on chain after transaction ${signature}`,
        );
      }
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
      if (current !== keypair.publicKey.toBase58()) {
        throw new Error(
          `payer ${keypair.publicKey.toBase58()} is not the current mint authority ${current}`,
        );
      }

      return setAuthority(
        conn,
        keypair,
        new PublicKey(mint),
        keypair,
        AuthorityType.MintTokens,
        newAuthority ? new PublicKey(newAuthority) : null,
      );
    },

    async setFreezeAuthority({ mint, currentAuthority, newAuthority }) {
      const info = await getMintInfo({ mint });
      const current = info?.freezeAuthority ?? null;
      if (current !== addressOrNull(currentAuthority)) {
        throw new Error(
          `freeze authority changed before update: expected ${addressOrNull(currentAuthority)}, got ${current}`,
        );
      }
      if (current !== keypair.publicKey.toBase58()) {
        throw new Error(
          `payer ${keypair.publicKey.toBase58()} is not the current freeze authority ${current}`,
        );
      }

      return setAuthority(
        conn,
        keypair,
        new PublicKey(mint),
        keypair,
        AuthorityType.FreezeAccount,
        newAuthority ? new PublicKey(newAuthority) : null,
      );
    },
  };
}

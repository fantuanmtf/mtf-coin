import { Keypair } from '@solana/web3.js';

export function createFakeChain({ failAt = null, mintExtra = 0n } = {}) {
  const calls = [];
  let mint = null;
  let tokenAccount = null;
  let metadata = null;

  const maybeFail = (step) => {
    if (failAt === step) {
      throw new Error(`simulated ${step} failure`);
    }
  };

  return {
    calls,

    clearFailure() {
      failAt = null;
    },

    snapshot() {
      return {
        mint: mint ? { ...mint } : null,
        tokenAccount: tokenAccount ? { ...tokenAccount } : null,
        metadata: metadata ? { ...metadata } : null,
      };
    },

    async getMint({ mint: address }) {
      calls.push('getMint');
      if (!mint || mint.address !== address) {
        return null;
      }
      return { ...mint };
    },

    async createMint({ decimals, mintAuthority, freezeAuthority, signer }) {
      calls.push('createMint');
      maybeFail('createMint');
      mint = {
        address: signer.publicKey.toBase58(),
        decimals,
        supply: 0n,
        mintAuthority,
        freezeAuthority,
      };
      return {
        mint: mint.address,
        signature: 'sig-create-mint',
      };
    },

    async getOrCreateTokenAccount({ mint: mintAddress, owner }) {
      calls.push('getOrCreateTokenAccount');
      maybeFail('createTokenAccount');
      if (tokenAccount) {
        return {
          tokenAccount: tokenAccount.address,
          signature: null,
          created: false,
        };
      }
      tokenAccount = {
        address: Keypair.generate().publicKey.toBase58(),
        mint: mintAddress,
        owner,
        amount: 0n,
      };
      return {
        tokenAccount: tokenAccount.address,
        signature: 'sig-create-token-account',
        created: true,
      };
    },

    async getTokenAccount({ tokenAccount: address }) {
      calls.push('getTokenAccount');
      if (!tokenAccount || tokenAccount.address !== address) {
        return null;
      }
      return { ...tokenAccount };
    },

    async mintTo({ amount }) {
      calls.push('mintTo');
      maybeFail('mintSupply');
      tokenAccount.amount += amount + mintExtra;
      mint.supply += amount + mintExtra;
      return 'sig-mint-to';
    },

    async getMetadataAccount({ mint: mintAddress }) {
      calls.push('getMetadataAccount');
      if (!metadata || metadata.mint !== mintAddress) {
        return null;
      }
      return { ...metadata };
    },

    async createMetadata({
      mint: mintAddress,
      updateAuthority,
      token,
      isMutable,
    }) {
      calls.push('createMetadata');
      maybeFail('createMetadata');
      metadata = {
        address: Keypair.generate().publicKey.toBase58(),
        mint: mintAddress,
        name: token.name,
        symbol: token.symbol,
        uri: token.metadataUri,
        updateAuthority,
        isMutable,
      };
      return {
        metadataPda: metadata.address,
        signature: 'sig-create-metadata',
      };
    },

    async setMintAuthority({ newAuthority }) {
      calls.push('setMintAuthority');
      maybeFail('setAuthorities');
      mint.mintAuthority = newAuthority;
      return 'sig-set-mint-authority';
    },

    async setFreezeAuthority({ newAuthority }) {
      calls.push('setFreezeAuthority');
      maybeFail('setAuthorities');
      mint.freezeAuthority = newAuthority;
      return 'sig-set-freeze-authority';
    },
  };
}

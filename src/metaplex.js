import { Keypair, PublicKey, TransactionInstruction } from '@solana/web3.js';
import {
  createMetadataAccountV3,
  findMetadataPda,
  mplTokenMetadata,
} from '@metaplex-foundation/mpl-token-metadata';
import { keypairIdentity, publicKey } from '@metaplex-foundation/umi';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';

export const METAPLEX_PROGRAM_ID = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';

export function toWeb3Instruction(instruction) {
  if (!instruction || typeof instruction !== 'object') {
    throw new Error('a Umi instruction is required');
  }
  if (!instruction.programId) {
    throw new Error('Umi instruction is missing programId');
  }
  if (!Array.isArray(instruction.keys)) {
    throw new Error('Umi instruction is missing keys');
  }

  let programId;
  try {
    programId = new PublicKey(instruction.programId);
  } catch {
    throw new Error(`invalid Umi instruction programId: ${instruction.programId}`);
  }

  return new TransactionInstruction({
    programId,
    keys: instruction.keys.map((key) => ({
      pubkey: new PublicKey(key.pubkey),
      isSigner: Boolean(key.isSigner),
      isWritable: Boolean(key.isWritable),
    })),
    data: Buffer.from(instruction.data || []),
  });
}

export function buildMetadataInstructions({
  rpcUrl,
  payer,
  mint,
  mintAuthority,
  updateAuthority,
  token,
  isMutable = false,
}) {
  if (!(payer instanceof Keypair)) {
    throw new Error('payer must be a web3.js Keypair');
  }
  if (!token?.name || !token?.symbol || !token?.metadataUri) {
    throw new Error('token must include name, symbol and metadataUri');
  }

  const umi = createUmi(rpcUrl).use(mplTokenMetadata());
  umi.use(
    keypairIdentity(umi.eddsa.createKeypairFromSecretKey(payer.secretKey)),
  );

  const mintPublicKey = publicKey(mint);
  const mintAuthorityPublicKey = publicKey(
    mintAuthority || payer.publicKey.toBase58(),
  );
  const updateAuthorityPublicKey = publicKey(
    updateAuthority || payer.publicKey.toBase58(),
  );

  const builder = createMetadataAccountV3(umi, {
    mint: mintPublicKey,
    mintAuthority: mintAuthorityPublicKey,
    payer: umi.identity,
    updateAuthority: updateAuthorityPublicKey,
    data: {
      name: token.name,
      symbol: token.symbol,
      uri: token.metadataUri,
      sellerFeeBasisPoints: 0,
      creators: null,
      collection: null,
      uses: null,
    },
    isMutable,
    collectionDetails: null,
  });

  const instructions = builder.getInstructions().map(toWeb3Instruction);
  const [metadataPda] = findMetadataPda(umi, { mint: mintPublicKey });

  return {
    instructions,
    metadataPda: metadataPda.toString(),
  };
}

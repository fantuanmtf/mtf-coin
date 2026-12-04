import { Keypair } from '@solana/web3.js';

export function resolveVerificationRpc(state, env = process.env) {
  if (env.RPC_URL) {
    return env.RPC_URL;
  }
  if (state?.rpc?.url) {
    return state.rpc.url;
  }
  throw new Error(
    'RPC URL was redacted from the deployment state; set RPC_URL to the same endpoint used for deployment',
  );
}

export function buildVerificationConfig(
  state,
  { rpcUrl, keypair = Keypair.generate() } = {},
) {
  if (!state?.token) {
    throw new Error('deployment state is missing token metadata');
  }
  if (!rpcUrl) {
    throw new Error('an RPC URL is required to verify a deployment');
  }
  if (!state.cluster || !state.payer || !state.recipient) {
    throw new Error('deployment state is missing network or account fields');
  }

  return {
    cluster: state.cluster,
    rpcUrl,
    payer: state.payer,
    recipient: state.recipient,
    updateAuthority: state.updateAuthority,
    keypair,
    decimals: state.token.decimals,
    supply: state.token.supply,
    metadataUri: state.token.metadataUri,
    token: state.token,
    immutableMetadata: state.immutableMetadata ?? false,
    revokeMintAuthority: state.expectedAuthorities?.mint == null,
    revokeFreezeAuthority: state.expectedAuthorities?.freeze == null,
  };
}

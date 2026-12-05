import { Keypair } from '@solana/web3.js';

import { computeRawSupply } from '../metadata.js';
import { STATE_SCHEMA_VERSION, redactRpcUrl } from '../state.js';

export const STEP_NAMES = Object.freeze([
  'createMint',
  'createTokenAccount',
  'mintSupply',
  'createMetadata',
  'setAuthorities',
  'verify',
]);

function log(logger, message) {
  if (typeof logger?.info === 'function') {
    logger.info(message);
  }
}

function addressOrNull(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  return value.toString();
}

function requireMatch(actual, expected, field) {
  if (actual !== expected) {
    throw new Error(
      `deployment state does not match current config: ${field}`,
    );
  }
}

export function createInitialState({ config, metadataSha256 }) {
  if (typeof metadataSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(metadataSha256)) {
    throw new Error('metadataSha256 must be a 64-character hex string');
  }

  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    status: 'in_progress',
    cluster: config.cluster,
    rpc: redactRpcUrl(config.rpcUrl),
    payer: config.payer,
    recipient: config.recipient,
    updateAuthority: config.updateAuthority,
    immutableMetadata: Boolean(config.immutableMetadata),
    token: {
      name: config.token.name,
      symbol: config.token.symbol,
      decimals: config.decimals,
      supply: config.supply,
      metadataUri: config.metadataUri,
      metadataSha256,
      image: config.token.image,
    },
    expectedAuthorities: {
      mint: config.revokeMintAuthority ? null : config.recipient,
      freeze: config.revokeFreezeAuthority ? null : config.recipient,
    },
    mint: null,
    pendingMint: null,
    tokenAccount: null,
    metadata: null,
    signatures: {},
    steps: Object.fromEntries(STEP_NAMES.map((name) => [name, 'pending'])),
    error: null,
  };
}

function validateStateForConfig(state, config) {
  if (state?.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new Error(
      `unsupported deployment state schema: ${state?.schemaVersion}`,
    );
  }
  if (!state.token) {
    throw new Error('deployment state is missing token metadata');
  }

  requireMatch(state.cluster, config.cluster, 'cluster');
  requireMatch(state.payer, config.payer, 'payer');
  requireMatch(state.recipient, config.recipient, 'recipient');
  requireMatch(state.updateAuthority, config.updateAuthority, 'updateAuthority');
  requireMatch(
    state.immutableMetadata,
    Boolean(config.immutableMetadata),
    'immutableMetadata',
  );
  requireMatch(state.token.name, config.token.name, 'token name');
  requireMatch(state.token.symbol, config.token.symbol, 'token symbol');
  requireMatch(state.token.decimals, config.decimals, 'token decimals');
  requireMatch(state.token.supply, config.supply, 'token supply');
  requireMatch(state.token.metadataUri, config.metadataUri, 'metadata URI');
}

export async function verifyState({
  config,
  chain,
  state,
  allowSupplyIncrease = false,
  expectedSupplyRaw = null,
}) {
  if (allowSupplyIncrease && expectedSupplyRaw !== null) {
    throw new Error(
      'allowSupplyIncrease and expectedSupplyRaw are mutually exclusive',
    );
  }

  const stateSupply = computeRawSupply(config.supply, config.decimals);
  let supplyTarget = stateSupply;
  let supplyMode = allowSupplyIncrease ? 'at-least' : 'exact';
  if (expectedSupplyRaw !== null && expectedSupplyRaw !== undefined) {
    try {
      supplyTarget = BigInt(expectedSupplyRaw);
    } catch {
      throw new Error('expectedSupplyRaw must be an integer');
    }
    if (supplyTarget < stateSupply) {
      throw new Error(
        `expected supply ${supplyTarget} is below the deployment state supply ${stateSupply}`,
      );
    }
    supplyMode = 'expected';
  }

  const mint = await chain.getMint({ mint: state.mint });
  if (!mint) {
    throw new Error(`mint account ${state.mint} was not found`);
  }
  if (mint.decimals !== config.decimals) {
    throw new Error(
      `mint decimals mismatch: expected ${config.decimals}, got ${mint.decimals}`,
    );
  }
  const observedSupply = BigInt(mint.supply);
  if (supplyMode === 'at-least') {
    if (observedSupply < stateSupply) {
      throw new Error(
        `mint supply is below the deployment state: expected at least ${stateSupply}, got ${observedSupply}`,
      );
    }
  } else if (observedSupply !== supplyTarget) {
    throw new Error(
      `mint supply mismatch: expected ${supplyTarget}, got ${observedSupply}`,
    );
  }
  if (addressOrNull(mint.mintAuthority) !== state.expectedAuthorities.mint) {
    throw new Error(
      `mint authority mismatch: expected ${state.expectedAuthorities.mint}, got ${addressOrNull(mint.mintAuthority)}`,
    );
  }
  if (addressOrNull(mint.freezeAuthority) !== state.expectedAuthorities.freeze) {
    throw new Error(
      `freeze authority mismatch: expected ${state.expectedAuthorities.freeze}, got ${addressOrNull(mint.freezeAuthority)}`,
    );
  }

  const account = await chain.getTokenAccount({
    tokenAccount: state.tokenAccount,
  });
  if (!account) {
    throw new Error(`token account ${state.tokenAccount} was not found`);
  }
  if (account.mint !== state.mint) {
    throw new Error(
      `token account mint mismatch: expected ${state.mint}, got ${account.mint}`,
    );
  }
  if (account.owner !== config.recipient) {
    throw new Error(
      `token account owner mismatch: expected ${config.recipient}, got ${account.owner}`,
    );
  }
  const accountAmount = BigInt(account.amount);
  if (supplyMode === 'exact') {
    if (accountAmount !== stateSupply) {
      throw new Error(
        `token account supply mismatch: expected ${stateSupply}, got ${account.amount}`,
      );
    }
  } else if (accountAmount > observedSupply) {
    throw new Error(
      `token account balance ${account.amount} exceeds the mint supply ${observedSupply}`,
    );
  }

  const metadata = await chain.getMetadataAccount({ mint: state.mint });
  if (!metadata) {
    throw new Error(`metadata account for ${state.mint} was not found`);
  }
  if (metadata.address !== state.metadata) {
    throw new Error(
      `metadata account mismatch: expected ${state.metadata}, got ${metadata.address}`,
    );
  }
  if (metadata.mint !== state.mint) {
    throw new Error(
      `metadata mint mismatch: expected ${state.mint}, got ${metadata.mint}`,
    );
  }
  if (metadata.name !== config.token.name) {
    throw new Error(
      `metadata name mismatch: expected ${config.token.name}, got ${metadata.name}`,
    );
  }
  if (metadata.symbol !== config.token.symbol) {
    throw new Error(
      `metadata symbol mismatch: expected ${config.token.symbol}, got ${metadata.symbol}`,
    );
  }
  if (metadata.uri !== config.metadataUri) {
    throw new Error(
      `metadata URI mismatch: expected ${config.metadataUri}, got ${metadata.uri}`,
    );
  }
  if (metadata.updateAuthority !== config.updateAuthority) {
    throw new Error(
      `metadata update authority mismatch: expected ${config.updateAuthority}, got ${metadata.updateAuthority}`,
    );
  }
  if (metadata.isMutable !== !config.immutableMetadata) {
    throw new Error(
      `metadata mutability mismatch: expected ${!config.immutableMetadata ? 'mutable' : 'immutable'}, got ${metadata.isMutable ? 'mutable' : 'immutable'}`,
    );
  }

  return true;
}

export async function deployToken({
  config,
  chain,
  store,
  metadataSha256,
  state: loadedState,
  statePath,
  mintKeypairFactory = Keypair.generate,
  logger = console,
  now = () => new Date(),
  deploymentId,
}) {
  if (!config || !chain || !store) {
    throw new Error('config, chain and store are required');
  }

  let state;
  let resolvedStatePath;

  if (loadedState) {
    if (!statePath) {
      throw new Error('statePath is required when resuming a deployment');
    }
    validateStateForConfig(loadedState, config);
    state = loadedState;
    resolvedStatePath = statePath;
    if (state.status === 'complete') {
      return { state, path: resolvedStatePath };
    }
    state.status = 'in_progress';
    state.error = null;
    store.save(state, resolvedStatePath, { now: now() });
  } else {
    const initial = createInitialState({ config, metadataSha256 });
    const created = store.create(initial, {
      id: deploymentId,
      now: now(),
    });
    state = created.state;
    resolvedStatePath = created.path;
  }

  state.steps ||= {};
  for (const name of STEP_NAMES) {
    if (!state.steps[name]) {
      state.steps[name] = 'pending';
    }
  }

  const save = () => store.save(state, resolvedStatePath, { now: now() });

  const step = async (name, operation) => {
    if (state.steps[name] === 'done') {
      log(logger, `[skip] ${name}`);
      return;
    }

    log(logger, `[step] ${name}`);
    state.steps[name] = 'running';
    state.error = null;
    save();

    try {
      await operation();
      state.steps[name] = 'done';
      save();
    } catch (error) {
      state.steps[name] = 'failed';
      state.status = 'failed';
      state.error = {
        step: name,
        message: error.message,
        at: now().toISOString(),
      };
      save();
      throw error;
    }
  };

  await step('createMint', async () => {
    if (state.mint) {
      const existing = await chain.getMint({ mint: state.mint });
      if (!existing) {
        throw new Error(`recorded mint ${state.mint} does not exist`);
      }
      return;
    }

    if (state.pendingMint) {
      const existing = await chain.getMint({ mint: state.pendingMint });
      if (existing) {
        state.mint = state.pendingMint;
        state.pendingMint = null;
        return;
      }
    }

    const mintKeypair = mintKeypairFactory();
    state.pendingMint = mintKeypair.publicKey.toBase58();
    save();

    const result = await chain.createMint({
      decimals: config.decimals,
      mintAuthority: config.payer,
      freezeAuthority: config.payer,
      signer: mintKeypair,
    });

    state.mint = result.mint || mintKeypair.publicKey.toBase58();
    state.pendingMint = null;
    if (result.signature) {
      state.signatures.createMint = result.signature;
    }
  });

  await step('createTokenAccount', async () => {
    if (state.tokenAccount) {
      const existing = await chain.getTokenAccount({
        tokenAccount: state.tokenAccount,
      });
      if (existing) {
        return;
      }
      throw new Error(
        `recorded token account ${state.tokenAccount} does not exist`,
      );
    }

    const result = await chain.getOrCreateTokenAccount({
      mint: state.mint,
      owner: config.recipient,
      payer: config.keypair,
    });

    const account = await chain.getTokenAccount({
      tokenAccount: result.tokenAccount,
    });
    if (!account) {
      throw new Error(`token account ${result.tokenAccount} was not created`);
    }
    if (account.mint !== state.mint) {
      throw new Error(
        `token account mint mismatch: expected ${state.mint}, got ${account.mint}`,
      );
    }
    if (account.owner !== config.recipient) {
      throw new Error(
        `token account owner mismatch: expected ${config.recipient}, got ${account.owner}`,
      );
    }

    state.tokenAccount = result.tokenAccount;
    if (result.signature) {
      state.signatures.createTokenAccount = result.signature;
    }
  });

  await step('mintSupply', async () => {
    const rawSupply = computeRawSupply(config.supply, config.decimals);
    const account = await chain.getTokenAccount({
      tokenAccount: state.tokenAccount,
    });
    if (!account) {
      throw new Error(`token account ${state.tokenAccount} was not found`);
    }

    const amount = BigInt(account.amount);
    if (amount === rawSupply) {
      return;
    }
    if (amount !== 0n) {
      throw new Error(
        `token account already has an unexpected balance: ${amount}`,
      );
    }

    const signature = await chain.mintTo({
      mint: state.mint,
      tokenAccount: state.tokenAccount,
      authority: config.keypair,
      amount: rawSupply,
    });
    if (signature) {
      state.signatures.mintSupply = signature;
    }
  });

  await step('createMetadata', async () => {
    const existing = await chain.getMetadataAccount({ mint: state.mint });
    if (existing) {
      state.metadata = existing.address;
      return;
    }
    if (state.metadata) {
      throw new Error(`recorded metadata account ${state.metadata} does not exist`);
    }

    const result = await chain.createMetadata({
      payer: config.keypair,
      mint: state.mint,
      mintAuthority: config.payer,
      updateAuthority: config.updateAuthority,
      token: {
        ...config.token,
        metadataUri: config.metadataUri,
      },
      isMutable: !config.immutableMetadata,
    });

    state.metadata = result.metadataPda;
    if (result.signature) {
      state.signatures.createMetadata = result.signature;
    }
  });

  await step('setAuthorities', async () => {
    const targetMintAuthority = config.revokeMintAuthority
      ? null
      : config.recipient;
    const targetFreezeAuthority = config.revokeFreezeAuthority
      ? null
      : config.recipient;

    state.expectedAuthorities = {
      mint: targetMintAuthority,
      freeze: targetFreezeAuthority,
    };

    let mint = await chain.getMint({ mint: state.mint });
    if (!mint) {
      throw new Error(`mint account ${state.mint} was not found`);
    }

    if (addressOrNull(mint.mintAuthority) !== targetMintAuthority) {
      const signature = await chain.setMintAuthority({
        mint: state.mint,
        currentAuthority: addressOrNull(mint.mintAuthority),
        newAuthority: targetMintAuthority,
      });
      if (signature) {
        state.signatures.setMintAuthority = signature;
      }
    }

    mint = await chain.getMint({ mint: state.mint });
    if (!mint) {
      throw new Error(`mint account ${state.mint} was not found after authority update`);
    }
    if (addressOrNull(mint.freezeAuthority) !== targetFreezeAuthority) {
      const signature = await chain.setFreezeAuthority({
        mint: state.mint,
        currentAuthority: addressOrNull(mint.freezeAuthority),
        newAuthority: targetFreezeAuthority,
      });
      if (signature) {
        state.signatures.setFreezeAuthority = signature;
      }
    }
  });

  await step('verify', async () => {
    await verifyState({ config, chain, state });
    state.status = 'complete';
    state.completedAt = now().toISOString();
  });

  if (state.status !== 'complete') {
    state.status = 'complete';
    state.completedAt ||= now().toISOString();
    save();
  }

  return { state, path: resolvedStatePath };
}

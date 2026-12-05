import path from 'node:path';
import { Connection } from '@solana/web3.js';

import { createWeb3Chain } from './deploy/web3-chain.js';
import { verifyState } from './deploy/engine.js';
import {
  assertExpectedNetwork,
  assertRpcTransportSecurity,
  getGenesisHash,
} from './network.js';
import { computeRawSupply } from './metadata.js';
import { formatRawAmount, parseUiAmount } from './mint-more.js';
import { createStateStore } from './state.js';
import { buildVerificationConfig, resolveVerificationRpc } from './verify.js';

function log(logger, message) {
  if (typeof logger?.info === 'function') {
    logger.info(message);
  }
}

function transactionSummary(label, signature, transaction) {
  return {
    label,
    signature,
    found: Boolean(transaction),
    slot: transaction?.slot ?? null,
    err: transaction?.meta?.err ?? null,
    logLines: transaction?.meta?.logMessages?.length ?? 0,
  };
}

export async function verifyDeployment({
  statePath,
  env = process.env,
  connectionFactory = (rpcUrl) => new Connection(rpcUrl, 'confirmed'),
  chainFactory = createWeb3Chain,
  logger = console,
  allowSupplyIncrease = false,
  expectedSupply = null,
} = {}) {
  if (!statePath) {
    throw new Error('a deployment state path is required');
  }
  if (allowSupplyIncrease && expectedSupply !== null) {
    throw new Error(
      '--allow-supply-increase and --expected-supply are mutually exclusive',
    );
  }

  const resolvedStatePath = path.resolve(statePath);
  const store = createStateStore({ stateDir: path.dirname(resolvedStatePath) });
  const state = store.load(resolvedStatePath);

  if (state.status !== 'complete') {
    throw new Error(
      `only complete deployments can be verified; ${resolvedStatePath} is ${state.status}`,
    );
  }
  for (const field of ['mint', 'tokenAccount', 'metadata']) {
    if (!state[field]) {
      throw new Error(`deployment state is missing ${field}`);
    }
  }

  const stateSupplyRaw = computeRawSupply(
    state.token.supply,
    state.token.decimals,
  );
  let expectedSupplyRaw = null;
  if (expectedSupply !== null && expectedSupply !== undefined) {
    expectedSupplyRaw = parseUiAmount(String(expectedSupply), {
      decimals: state.token.decimals,
      field: 'expected supply',
      allowZero: true,
    });
    if (expectedSupplyRaw < stateSupplyRaw) {
      throw new Error(
        `expected supply ${expectedSupplyRaw} is below the deployment state supply ${stateSupplyRaw}`,
      );
    }
  }
  const supplyMode =
    expectedSupplyRaw !== null
      ? 'expected'
      : allowSupplyIncrease
        ? 'at-least'
        : 'exact';

  const rpcUrl = resolveVerificationRpc(state, env);
  assertRpcTransportSecurity(rpcUrl);
  log(logger, `[verify] state ${resolvedStatePath}`);
  log(logger, `[verify] RPC ${rpcUrl}`);

  const connection = connectionFactory(rpcUrl);
  const genesisHash = await getGenesisHash(connection);
  const network = assertExpectedNetwork({
    expectedCluster: state.cluster,
    genesisHash,
    rpcUrl,
  });
  log(
    logger,
    `[verify] network ${network.actualCluster} (genesis ${genesisHash})`,
  );

  const config = buildVerificationConfig(state, { rpcUrl });
  const chain = chainFactory({ connection, config, logger });
  await verifyState({
    config,
    chain,
    state,
    allowSupplyIncrease: supplyMode === 'at-least',
    expectedSupplyRaw,
  });
  log(logger, '[verify] mint, token account and metadata match the state');
  if (supplyMode === 'at-least') {
    log(logger, '[verify] supply is at least the deployment state supply');
  } else if (supplyMode === 'expected') {
    log(logger, '[verify] supply matches the requested expected supply');
  }

  const transactions = [];
  for (const [label, signature] of Object.entries(state.signatures ?? {})) {
    if (!signature) {
      continue;
    }
    const transaction = await connection.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    if (!transaction) {
      throw new Error(
        `recorded transaction ${label} not found on chain: ${signature}`,
      );
    }
    if (transaction.meta?.err) {
      throw new Error(
        `recorded transaction ${label} failed on chain: ${JSON.stringify(transaction.meta.err)}`,
      );
    }
    transactions.push(transactionSummary(label, signature, transaction));
    log(logger, `[verify] transaction ${label} confirmed at slot ${transaction.slot}`);
  }

  const observedMint = await chain.getMint({ mint: state.mint });
  const observedSupply = BigInt(observedMint.supply);
  const summary = {
    statePath: resolvedStatePath,
    status: state.status,
    cluster: state.cluster,
    network: network.actualCluster,
    rpcUrl,
    mint: state.mint,
    tokenAccount: state.tokenAccount,
    metadata: state.metadata,
    token: {
      name: state.token.name,
      symbol: state.token.symbol,
      decimals: state.token.decimals,
      supply: state.token.supply,
    },
    supplyCheck: {
      mode: supplyMode,
      stateExpected: state.token.supply,
      stateExpectedRaw: stateSupplyRaw.toString(),
      expectedRaw:
        expectedSupplyRaw === null ? null : expectedSupplyRaw.toString(),
      observedRaw: observedSupply.toString(),
      observedUi: formatRawAmount(observedSupply, state.token.decimals),
    },
    expectedAuthorities: state.expectedAuthorities,
    transactions,
  };

  return {
    state,
    statePath: resolvedStatePath,
    rpcUrl,
    network,
    transactions,
    summary,
  };
}

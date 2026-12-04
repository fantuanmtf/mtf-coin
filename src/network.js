export const GENESIS_HASHES = Object.freeze({
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
});

const CLUSTER_BY_GENESIS_HASH = new Map(
  Object.entries(GENESIS_HASHES).map(([cluster, hash]) => [hash, cluster]),
);

export function clusterForGenesisHash(genesisHash) {
  return CLUSTER_BY_GENESIS_HASH.get(genesisHash) ?? 'unknown';
}

export function isMainnetGenesis(genesisHash) {
  return genesisHash === GENESIS_HASHES['mainnet-beta'];
}

export function isLocalRpcUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0'].includes(
    url.hostname.toLowerCase(),
  );
}

export function assertRpcTransportSecurity(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid RPC URL: ${value}`);
  }

  if (url.username || url.password) {
    throw new Error(
      'RPC URL must not contain credentials; use an HTTPS endpoint without userinfo',
    );
  }

  if (url.protocol !== 'https:' && !isLocalRpcUrl(value)) {
    throw new Error(
      'RPC URL must use HTTPS; plain HTTP is only allowed for a loopback local validator',
    );
  }

  return true;
}

export function assertExpectedNetwork({
  expectedCluster,
  genesisHash,
  rpcUrl,
}) {
  const actualCluster = clusterForGenesisHash(genesisHash);

  if (expectedCluster === 'local') {
    if (!isLocalRpcUrl(rpcUrl)) {
      throw new Error(
        'local cluster requires a loopback RPC URL (localhost, 127.0.0.1, or ::1)',
      );
    }
    if (actualCluster === 'mainnet-beta') {
      throw new Error(
        'local cluster refused: RPC returned the mainnet genesis hash',
      );
    }
    return { actualCluster: 'local', isMainnet: false, isLocal: true };
  }

  if (actualCluster === 'unknown') {
    throw new Error(
      `unrecognized genesis hash ${genesisHash}; refusing to send transactions`,
    );
  }

  if (actualCluster !== expectedCluster) {
    throw new Error(
      `network mismatch: expected ${expectedCluster} but RPC returned ${actualCluster}`,
    );
  }

  return {
    actualCluster,
    isMainnet: actualCluster === 'mainnet-beta',
    isLocal: false,
  };
}

export function assertMainnetConfirmation({
  genesisHash,
  iMeanMainnet,
}) {
  if (isMainnetGenesis(genesisHash) && iMeanMainnet !== 'yes') {
    throw new Error(
      'mainnet transaction blocked: set I_MEAN_MAINNET=yes after verifying the recipient and token config',
    );
  }
}

export async function getGenesisHash(connection) {
  return connection.getGenesisHash();
}

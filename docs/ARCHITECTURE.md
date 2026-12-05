# Architecture

The project is intentionally small: plain JavaScript, ESM, Node's built-in test runner, and no application framework. The deployment flow is split into pure/testable modules and two thin chain adapters.

## Data flow

```text
token.config.json ──► config.js ──► create-token.js
                         │                │
                         ├─ metadata.js   ├─ network.js
                         ├─ state.js      ├─ deploy/engine.js
                         └─ verify.js     ├─ deploy/web3-chain.js
                                          └─ deployments/<id>.json

Squads v4 multisig ──► scripts/squads-mint.js ──► src/squads-mint.js
                                │                       │
                                │                       ├─ @sqds/multisig
                                │                       ├─ token-accounts.js
                                │                       └─ logs/squads-mint-*.json
                                └─ HTTP polling RPC (no WebSocket)
```

`create-token.js` is the orchestration entry point. It does not contain the deployment steps; those live in `deploy/engine.js`.

A separate flow handles later inflation when the mint authority was retained:

```text
deployments/<id>.json ──► mint-more.js ──► deploy/web3-chain.js
        or --mint              │
                               └─ logs/mint-more-<timestamp>.json
```

## Modules

### `src/config.js`

Loads `.env`, parses CLI arguments, loads the token config, validates keypair permissions, and resolves recipient/update authority/state paths.

It returns a plain config object. The engine and chain adapters never read `process.env` directly. This keeps tests deterministic.

### `src/metadata.js`

Pure metadata logic:

- `normalizeTokenConfig` / `loadTokenConfig`;
- `buildMetadataDocument`;
- `canonicalJson` / `metadataHash`;
- `validateMetadataDocument`;
- `preflightMetadata` (HTTPS fetch, timeout, size limit, exact identity match);
- `computeRawSupply` (u64-safe supply math).

The metadata JSON is generated from `token.config.json`; it is not maintained by hand.

### `src/network.js`

Maps known genesis hashes to clusters and enforces the network gate:

- mainnet: `5eykt...`;
- devnet: `EtWT...`;
- testnet: `4uhc...`;
- local: loopback only, unknown genesis allowed, mainnet genesis refused.

`assertMainnetConfirmation` adds the explicit `I_MEAN_MAINNET=yes` requirement.

### `src/state.js`

Deployment state persistence:

- `createDeploymentId`;
- `redactRpcUrl`;
- `createStateStore` with `create`, `save`, `load`.

Files are created with `wx`, mode `0600`; directories `0700`; saves are atomic (temp + fsync + rename); paths are constrained to the state directory. Custom RPC URLs are never written.

### `src/token-accounts.js`

Derives the canonical associated token account with
`allowOwnerOffCurve: true`. Both the real and bankrun chain adapters use it, so
a Squads vault PDA, program PDA, or other off-curve owner can hold an ATA; the
default SPL helper would throw `TokenOwnerOffCurveError` before the account
could be derived.

### `src/mint-more.js`

Guarded inflation for a retained single-key mint authority:

- parse `--state`/`--mint`, `--to`, `--amount`, `--max-supply`, keypair, RPC,
  cluster, decimals, and `--confirm`;
- load a complete deployment state and reuse its mint, cluster, and decimals;
- exact UI-to-raw `u64` conversion with zero, precision, and overflow checks;
- mint-authority, decimals, and optional total-supply cap checks;
- create the destination ATA and send `mintTo` through the chain adapter;
- verify the observed supply delta and recipient balance after sending;
- build and write a redacted, mode-`0600` audit record under `logs/`.

`prepareMintMore` is read-only and runs even without `--confirm`;
`executeMintMore` is the only function that creates an ATA or sends a
transaction. Both use the existing `getMint`, `getTokenAccount`,
`getOrCreateTokenAccount`, and `mintTo` chain interface, so bankrun tests
exercise the same orchestration as the real web3 adapter.

### `src/squads-mint.js`

Squads v4 multisig inflation for a vault-owned mint authority:

- parse `status`, `propose`, `approve`, and `execute`;
- verify the multisig account owner is the Squads v4 program;
- derive the vault PDA and require it to equal the on-chain mint authority;
- build a `mintTo` vault transaction and proposal, creating the recipient ATA in
  the same transaction when needed;
- decode the on-chain vault transaction instead of trusting command-line
  mint/amount values for approve and execute;
- reject non-members, duplicate approvals, unapproved executions, expired or
  mismatched proposals, and address lookup tables;
- send with HTTP polling, re-read supply and destination balances, and require
  exact deltas;
- write redacted mode-`0600` audit records under `logs/`.

The CLI is deliberately explicit: `propose` is a read-only preflight without
`--confirm`; `approve` and `execute` always require `--confirm`. Mainnet sends
also require `I_MEAN_MAINNET=yes` and the genesis hash gate.

### `src/metaplex.js`

Builds the Metaplex `createMetadataAccountV3` instructions with Umi, then converts them to web3.js `TransactionInstruction`s with `toWeb3Instruction`. Both the real chain adapter and bankrun use this builder, so the metadata instruction cannot drift between tests and production.

### `src/deploy/engine.js`

The chain-agnostic eight-part engine:

1. `createInitialState`;
2. `deployToken`;
3. `verifyState`.

`deployToken` runs six steps:

```text
createMint → createTokenAccount → mintSupply
           → createMetadata → setAuthorities → verify
```

Each step is saved as `pending`/`running`/`done`/`failed`. Resume validation compares the state with the current config; a mismatch is refused. Supply minting is idempotent: if the ATA already has the exact expected amount, it does not mint again.

The engine depends only on the chain adapter interface:

```js
getMint({ mint })
getTokenAccount({ tokenAccount })
getMetadataAccount({ mint })
createMint({ decimals, mintAuthority, freezeAuthority, signer })
getOrCreateTokenAccount({ mint, owner, payer })
mintTo({ mint, tokenAccount, authority, amount })
createMetadata({ payer, mint, mintAuthority, updateAuthority, token, isMutable })
setMintAuthority({ mint, currentAuthority, newAuthority })
setFreezeAuthority({ mint, currentAuthority, newAuthority })
```

### `src/deploy/web3-chain.js`

Real Solana implementation using `Connection`, SPL Token helpers, and Umi for metadata reads. It confirms every transaction and asserts authority transitions before signing. Token-account derivation goes through `src/token-accounts.js`, so off-curve owners (including Squads vault PDAs) are supported.

### `src/deploy/bankrun-chain.js`

In-process `solana-bankrun` implementation of the same interface. It is what makes `npm test` exercise the real engine without a validator process.

### `src/verify.js` and `src/verify-deployment.js`

`src/verify.js` reconstructs a read-only verification config from a state file, handling redacted RPC URLs. `src/verify-deployment.js` loads the state, checks genesis, re-reads on-chain accounts, and checks every recorded transaction.

`verifyState` supports three supply policies:

- default: mint supply and the recorded ATA balance equal the deployment state;
- `allowSupplyIncrease`: mint supply is at least the deployment state, the ATA
  balance does not exceed total supply, and authorities/owner/decimals/metadata
  are still checked;
- `expectedSupplyRaw`: mint supply equals an explicit post-inflation total that
  must be at least the deployment state supply.

The deployment engine itself always uses the exact policy during deployment.
Only the independent verify CLI exposes the relaxed modes.

### `src/create-token.js`

CLI glue:

- load config and canonical metadata;
- preflight metadata;
- verify network;
- check balance;
- create/load state;
- run engine;
- print result and next command.

It deliberately contains no token-construction logic.

## State schema (v1)

```ts
{
  schemaVersion: 1,
  status: 'in_progress' | 'failed' | 'complete',
  cluster: string,
  rpc: { url: string|null, host: string|null, custom: boolean, local: boolean },
  payer: string,
  recipient: string,
  updateAuthority: string,
  immutableMetadata: boolean,
  token: {
    name, symbol, decimals, supply, metadataUri, metadataSha256, image
  },
  expectedAuthorities: { mint: string|null, freeze: string|null },
  mint: string|null,
  pendingMint: string|null,
  tokenAccount: string|null,
  metadata: string|null,
  signatures: Record<string, string>,
  steps: Record<StepName, 'pending'|'running'|'done'|'failed'>,
  error: { step, message, at } | null,
  createdAt: string,
  updatedAt: string,
  completedAt?: string
}
```

No private key material is ever written.

## Invariants

- A deployment ID is unique and never overwritten.
- A resume must match cluster, payer, recipient, update authority, metadata mutability, and token identity exactly.
- A mint is created once; `pendingMint` is persisted before sending.
- Deployment completion and default verification require mint supply to equal
  `supply × 10^decimals` exactly. Independent verification can opt into an
  explicit post-inflation policy without weakening the deployment engine.
- Mint/freeze authorities must equal the state's expected values.
- The ATA owner must be the recipient.
- Metadata name/symbol/URI must match the config.
- A complete state is a no-op on re-entry.

## Testing strategy

- Unit tests for every pure module.
- Fake chain for engine state-machine tests (failure, resume, idempotency, mismatch).
- Bankrun integration for real instruction encoding and account decoding,
  including off-curve PDA owners and post-inflation verification.
- Unit tests for Squads argument parsing, vault/member/authority checks,
  proposal instruction decoding, and audit redaction.
- A manual DevNet smoke of the full propose/approve/execute flow against a
  disposable test mint and the project's 2-of-3 multisig.
- Local validator smoke for the real `Connection` adapter and CLI.
- Repo-asset integration for token config ↔ metadata ↔ logo consistency.

## Deliberate non-goals

- TypeScript or a web framework.
- A backend service.
- Liquidity/market-making.
- Token pricing or trading.
- Storing private keys in state.
- Hardware-wallet signing (Squads v4 multisig inflation is supported through
  the dedicated `squads:mint` CLI).

# Security Policy

## Supported versions

Security fixes are applied to the `main` branch. There are no maintained release branches at this stage.

## Reporting a vulnerability

Please **do not** open a public issue containing:

- private keys or seed phrases;
- RPC provider API keys;
- reproducible steps that would let someone drain a live deployment;
- unredacted deployment state or logs.

Use GitHub's **private vulnerability reporting** for this repository:

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability**.
3. Include the affected file/commit, impact, reproduction steps, and any suggested fix.

If private reporting is unavailable, open a minimal public issue asking for a private channel, without technical details. Do not include secrets.

## Threat model

### Assets we protect

- The payer keypair and any recipient/update-authority keypair.
- The fixed-supply guarantee after mint authority revocation.
- The metadata name/symbol/image/URI shown to wallets.
- The integrity of the deployment state record.
- RPC credentials, which often double as paid-service secrets.

### Adversaries and failure modes

- A mistyped or malicious RPC endpoint that reports the wrong cluster.
- A custom RPC URL containing an API key that leaks through a shared state file.
- A stale `metadata/token.json` that disagrees with `token.config.json`.
- A public metadata URL that serves a different token identity.
- A failed deployment that is restarted and creates a second mint.
- A world-readable keypair on a shared machine.
- A user who runs a mainnet command while believing they are on devnet.
- Dependency compromise or a known vulnerability in the Solana JavaScript stack.

### In scope

- Network/cluster confusion.
- State-file overwrite or secret leakage.
- Metadata/config divergence.
- Mint duplication on retry.
- Authority-handling bugs.
- Supply/decimals/mint-account verification gaps.
- Unsafe default flags.

### Out of scope

- Keypair theft from a compromised host.
- RPC provider logging or censorship.
- Wallet/Explorer UI bugs.
- Market price, liquidity, or trading behavior.
- Legal/regulatory classification of the token.
- GitHub account compromise that changes `main` or release assets.

## Security controls in this repository

- **Genesis-hash network gate.** The RPC's genesis hash must match the expected cluster; `local` must be loopback; mainnet additionally requires `I_MEAN_MAINNET=yes`.
- **No overwrite.** Deployment state files are created with `wx`; an existing ID is an error.
- **Atomic state writes.** Temp file + `fsync` + rename, mode `0600`, directory `0700`.
- **No secrets in state.** Only public keys, signatures, token identity, and redacted RPC metadata are stored.
- **RPC redaction.** Custom RPC URLs (query keys, path tokens, secret subdomains) are replaced by `{custom:true}`.
- **Keypair permission check.** Real runs reject group/world-readable keypair files on POSIX.
- **Recipient required.** A real run cannot silently deploy the entire supply to the payer.
- **Metadata preflight.** Local and remote metadata must agree on name, symbol, image, and file list.
- **Resumable state machine.** A failed `mintSupply` or later step resumes without creating a new mint.
- **Independent verification.** `npm run verify` re-reads mint, ATA, metadata, and every recorded transaction.
- **Safe defaults.** Mint and freeze authorities are revoked by default.

## Operational guidance

- Use a dedicated keypair for deployment, not your main wallet.
- Keep keypairs at mode `0600` and outside the repository.
- Never paste a keypair into a shell command that will be saved in history; prefer `.env` or a file path.
- Use a trusted RPC. For high-value mainnet deployments, verify with a second RPC provider.
- Do not commit `.env`, `deployments/`, `logs/`, `.local/`, or `dist/`.
- Treat metadata hosted on a mutable branch as mutable content. Use Arweave/IPFS or a commit-pinned URL for mainnet.
- Run `npm run metadata:check`, `npm run check`, and `npm test` before every release.
- Review dependency changes. `npm audit` currently reports transitive issues in the legacy web3.js v1 stack; do not apply `npm audit fix` blindly.

## Secret-handling incident

If a keypair or RPC key may have leaked:

1. Stop using the affected keypair/RPC key immediately.
2. Move remaining SOL and token authority to a new keypair if possible.
3. If mint authority was not yet revoked, revoke it or transfer it to a safe address.
4. Rotate the RPC key with the provider.
5. Review deployment state and logs for unexpected transactions.
6. Report the incident privately if it involves a vulnerability in this code.

## Dependency security

This project intentionally stays on the Solana JavaScript v1 stack because the deployment code depends on `@solana/web3.js` v1 and `@solana/spl-token` v0.4. The current audit report includes transitive `bigint-buffer` findings. A migration to web3.js v3 / `@solana/kit` is a separate, test-heavy change; it should not be rushed into a token launch.

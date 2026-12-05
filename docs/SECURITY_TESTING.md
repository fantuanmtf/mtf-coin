# Security Testing

This repository deploys a standard Solana SPL Token and a Metaplex Token
Metadata account. It does not ship a custom on-chain program, so there is no
custom chain to attack. The real attack surface is:

1. token authorities: mint, freeze, and metadata update authority;
2. the deployment engine, state files, and RPC boundary;
3. key management and metadata hosting;
4. the wallet dApp that will display and transfer MTF.

Solana's consensus and the SPL Token/Metaplex programs are outside this
repository's control. Do not test them by attacking public RPC providers,
faucets, validators, or other users.

## Current DevNet target

The current DevNet token is:

- mint: `GK1uy7hG9eQmKLpBebzAafsjr25nMsLG92uLAPaopAZh`
- supply: `1,000,000,000` MTF, decimals `6`
- mint authority: `null` (revoked)
- freeze authority: `null` (revoked)
- metadata: mutable, update authority `Bb1PUVW2aRS2dKRSdPsUtYk2JtrHG6VRZ81SbQoE18su`
- holder: the recipient ATA controlled by `A2FLcUspPPBxyY59giyuJHY6QBBZmpepdavJrmC5EseH`

The only privileged on-chain role left is the metadata update authority. A
compromised `Bb1` key can replace the logo, description, or metadata URI, but
it cannot mint or freeze tokens. A compromised `A2FL` key can transfer the
supply.

**Never run active attack transactions against this production DevNet mint.**
The red-team script below creates its own disposable mint instead.

## 1. Unit and integration tests

```bash
npm test
```

The suite covers configuration limits, metadata hashing and preflight,
genesis-hash network checks, atomic state writes, append-only state files,
RPC redaction, deployment resume/idempotency, authority transfers, supply
checks, mint-more amount/cap parsing and audit redaction, and independent
verification.

## 2. Bankrun authority suite

```bash
npm run fetch:mpl
npm run test:security
```

`test:security` runs `test/integration/security-authorities.test.js` against
an in-process validator with the real Metaplex program. It covers:

- revoked mint authority cannot mint; supply and authority stay unchanged;
- a retained mint authority can mint (positive control);
- revoked freeze authority cannot freeze; the account stays initialized;
- a retained freeze authority can freeze and thaw (positive control);
- revoked authorities cannot be re-enabled with `setAuthority`;
- an attacker cannot transfer or close the recipient's token account;
- the owner can transfer (positive control) and cannot close an account with a
  balance;
- an attacker cannot update metadata;
- the update authority can update mutable metadata (positive control);
- immutable metadata rejects even the update authority;
- a delegate cannot exceed its allowance or spend after revocation.

The suite skips itself when `.local/mpl_token_metadata.so` is missing. CI's
`bankrun` job fetches the program and runs both `smoke:bankrun` and
`test:security`.

## 2b. Bankrun mint-more suite

```bash
npm run fetch:mpl
npm run test:mint-more
```

`test:mint-more` uses the same in-process validator and a real SPL mint whose
mint authority is a keypair. It covers:

- a positive `mintTo` that creates the destination ATA and verifies the exact
  supply delta and recipient balance;
- a read-only preflight that sends nothing and creates no ATA;
- an unauthorized on-chain `mintTo` that fails and leaves supply unchanged;
- the tool refusing a keypair that is not the mint authority;
- the optional max-supply cap, including the exact boundary;
- a decimals mismatch;
- a revoked mint authority.

The suite skips itself when `.local/mpl_token_metadata.so` is missing. CI's
`bankrun` job runs it after `test:security`.

## 3. DevNet red-team

```bash
# Preview without sending anything.
npm run redteam:devnet -- --dry-run

# Deploy a disposable MTF Red Team token and run the attacks.
npm run redteam:devnet -- --confirm
```

If plain DNS/TCP to the public DevNet RPC is blocked, run it through the local
proxy:

```bash
torsocks npm run redteam:devnet -- --confirm
# or route through the Xray HTTP proxy with a proxy-aware Node setup
```

The script:

- requires a payer keypair with at least `0.03 SOL` (the run costs roughly
  `0.017 SOL` in fees and rent);
- reads the RPC genesis hash and refuses anything that is not DevNet;
- deploys a disposable `MTF Red Team` / `MTFRT` token with a random recipient
  and update authority, then revokes mint and freeze authority;
- verifies the resulting mint, ATA, and metadata before attacking;
- sends seven transactions that must fail, using an ephemeral attacker key;
- verifies that the mint, supply, authorities, ATA, and metadata are unchanged;
- writes a JSON report to `logs/redteam-devnet-....json` (gitignored).

The attack matrix is:

| Attempt | Expected result |
|---|---|
| `mintTo` without mint authority | program error; supply unchanged |
| `freezeAccount` without freeze authority | program error; account state unchanged |
| `setAuthority(MintTokens)` without authority | program error; authority stays `null` |
| `setAuthority(FreezeAccount)` without authority | program error; authority stays `null` |
| transfer from the recipient without owner signature | program error; balances unchanged |
| close the recipient token account without owner signature | program error; account still exists |
| update metadata without update authority | program error; URI, authority, and mutability unchanged |

Each attack is classified as `failed-as-expected`, `unexpected-success`, or
`inconclusive`. The script exits non-zero unless every attack fails with an
on-chain `InstructionError` and the before/after snapshots are identical.

### Reusing a red-team state

```bash
npm run redteam:devnet -- \
  --state deployments/redteam-devnet-....json \
  --confirm
```

The script refuses to reuse a state unless the file is named `redteam-*.json`
and the token is exactly `MTF Red Team` / `MTFRT`. This is a deliberate guard
against accidentally pointing active attacks at the production `GK1...` mint.

### Last verified run

On 2026-12-04 the script deployed red-team mint
`EVMWN5GKsSJioasrmYuJci35BKuUtvyTeGiMUszCvawE` and all seven attacks failed as
expected; the before/after state was identical. The report is under `logs/`.

## 4. Wallet dApp tests (planned)

The wallet should connect to existing wallets (Phantom, Solflare, MetaMask
Solana, or WalletConnect) and never hold private keys. Its security tests are
different from the token tests:

- **Mint pinning:** three tokens named MTF exist on DevNet. The wallet must
  identify MTF by mint `GK1...`, not by name or symbol.
- **Amount conversion:** `1 MTF = 1,000,000` raw units at 6 decimals. Test
  that the UI cannot send 1,000,000 MTF when the user typed 1.
- **Recipient display:** show the full address or a verifiable chunked form;
  test clipboard substitution and QR-code replacement.
- **Transaction simulation:** show expected balance changes and block failed
  simulations. Do not trust a single RPC for both simulation and broadcast.
- **Malicious RPC:** use a local proxy that rewrites balances or simulation
  results; the wallet must fail closed or warn.
- **Metadata XSS:** serve a metadata document containing HTML/script; the
  wallet must render it as text and enforce a Content Security Policy.
- **Supply chain:** lockfile, `npm audit`, dependency pinning, Semgrep, and a
  ZAP baseline scan of the built site.
- **Phishing:** pin the official domain, never ask for a seed phrase, and
  verify wallet-adapter origins.

Playwright is the preferred E2E driver. A reproducible exploit proof can be
run with Sabba against the local wallet service; it is not useful against the
SPL Token program itself.

## Safety rules

- Use a dedicated payer and never print or commit a secret key.
- Keep keypairs at mode `0600` and out of cloud-synced folders.
- Run active attacks only against a disposable red-team mint.
- Do not attack public RPC endpoints, faucets, validators, or other users.
- Treat DevNet as a test network: it can be reset, rate-limited, or changed.
- For mainnet, use a hardware wallet or multisig for the recipient and
  metadata authority, and decide whether metadata should be immutable.
- GitHub Pages content is mutable. For permanent metadata, pin the JSON and
  logo to Arweave/IPFS or a commit-pinned controlled host.

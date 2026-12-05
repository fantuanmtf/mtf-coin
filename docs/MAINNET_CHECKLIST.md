# Mainnet Launch Checklist

This is a safety gate, not a marketing checklist. If any item is unchecked, do not run `npm run create:mainnet`.

## 1. Token identity

- [ ] `token.config.json` has the final name, symbol, decimals, supply, description, image, and metadata URI.
- [ ] `name` is at most 32 UTF-8 bytes; `symbol` is at most 10 UTF-8 bytes.
- [ ] `supply` × `10^decimals` fits in `u64`.
- [ ] `npm run metadata:build` has been run after the last identity change.
- [ ] `npm run metadata:check` passes.
- [ ] `metadata/token.json` is committed.
- [ ] `assets/logo-512.png` is the final 512×512 image, not a placeholder.
- [ ] You have the right to use every image and text asset in the metadata.

## 2. Metadata hosting

- [ ] `metadataUri` is HTTPS and opens in a logged-out browser.
- [ ] `image` is HTTPS and opens in a logged-out browser.
- [ ] The remote JSON has the same `name`, `symbol`, `image`, and `properties.files` as `metadata/token.json`.
- [ ] `npm run metadata:preflight` passes against the live URL (this checks the canonical JSON hash, not just the raw file bytes).
- [ ] You understand that GitHub Pages content can change even if on-chain metadata is immutable.
- [ ] For a permanent launch, the URI is Arweave/IPFS or a commit-pinned URL.
- [ ] You have recorded the canonical metadata SHA-256 printed by `npm run metadata:build`.

Quick checks:

```bash
npm run metadata:build
npm run metadata:check
npm run metadata:preflight
curl -fsSI "$IMAGE_URL" | head
```

`npm run metadata:preflight` fetches the public JSON, validates its identity fields, and compares its canonical hash with the committed `metadata/token.json`. The CLI performs the same check before a real deployment, but do not rely on it alone.

## 3. Network and RPC

- [ ] `CLUSTER=mainnet-beta` in `.env`.
- [ ] `RPC_URL` is a trusted mainnet endpoint you control or pay for.
- [ ] The RPC provider is not a devnet/testnet proxy.
- [ ] You accept that the RPC provider can see your requests and may log them.
- [ ] For high-value launches, you have a second RPC provider available for independent verification.
- [ ] `I_MEAN_MAINNET=yes` is set **only for this run**.

The CLI reads the genesis hash and refuses anything that is not mainnet when `CLUSTER=mainnet-beta`.

## 4. Keys and recipient

- [ ] `KEYPAIR_PATH` points to a dedicated deployment keypair, not your main wallet.
- [ ] `chmod 600 "$KEYPAIR_PATH"` has been applied.
- [ ] The keypair is not in the repository, a screenshot, a chat, or a cloud-synced folder.
- [ ] `RECIPIENT_WALLET` is correct and controlled by you.
- [ ] `UPDATE_AUTHORITY` is correct (defaults to recipient).
- [ ] You have verified the recipient address character-by-character or by scanning a QR code from the wallet itself.
- [ ] You have decided whether to revoke mint authority (`REVOKE_MINT_AUTHORITY=true` is the safe default).
- [ ] You have decided whether to revoke freeze authority (`REVOKE_FREEZE_AUTHORITY=true` is the safe default).
- [ ] You have decided `IMMUTABLE_METADATA`; if `true`, you accept that the on-chain URI cannot be changed later.

## 5. Funds and simulation

- [ ] Payer has at least 0.05 SOL for fees and rent (0.03 SOL is the hard minimum; leave headroom).
- [ ] You have run `npm run dry-run` on the final config.
- [ ] You have run a full devnet deployment with the same code and metadata shape.
- [ ] You have run `npm run verify -- <devnet-state>` and it passed.
- [ ] You have run `npm test`, `npm run check`, `npm run metadata:check`, and `npm run metadata:preflight`.
- [ ] You have run `npm run test:security` and, against a disposable red-team mint, `npm run redteam:devnet -- --confirm`.
- [ ] You did not run active attack transactions against the production mint or the recipient's supply.
- [ ] You have reviewed the diff since the last known-good commit.

## 6. Execute

```bash
npm run dry-run
npm run create:mainnet
```

Do not run a second `create:mainnet` if the first run fails. Read the state file:

```bash
cat deployments/mainnet-beta-*.json
```

Then resume:

```bash
node src/create-token.js --resume deployments/mainnet-beta-....json --confirm
```

## 7. Verify immediately

```bash
npm run verify -- deployments/mainnet-beta-....json
```

- [ ] `status` is `complete`.
- [ ] Mint decimals/supply match `token.config.json`.
- [ ] Mint authority is `null` (or the intended recipient if not revoked).
- [ ] Freeze authority is `null` (or the intended recipient if not revoked).
- [ ] Token account owner is the recipient.
- [ ] Token account amount equals the full supply.
- [ ] Metadata PDA exists and owner is the Metaplex program.
- [ ] Metadata name/symbol/URI match.
- [ ] Every recorded transaction is found and has no error.

For a second opinion, run verification again with a different `RPC_URL`.

## 8. Publish and archive

- [ ] Save the state file, verification JSON, metadata SHA-256, and transaction signatures in a private archive.
- [ ] Publish the mint address and metadata URI through an official channel.
- [ ] Do not publish API keys, keypairs, or private deployment logs.
- [ ] Tag the release commit used for the deployment.
- [ ] Record the exact commit, metadata hash, mint address, and recipient.
- [ ] If anything looks wrong, stop and do not “fix” it by creating a second mint without a written incident plan.

## 9. After launch

- [ ] Confirm the token appears correctly in at least two wallets/explorers.
- [ ] Confirm the logo loads from a logged-out browser.
- [ ] Confirm the mint authority is revoked (if intended).
- [ ] Monitor the mint account for unexpected authority changes.
- [ ] Keep the deployment keypair only as long as needed; rotate or retire it.
- [ ] Document how holders can verify the mint address independently.

## 10. Optional: later inflation with `mint-more`

This section only applies if you deliberately retained the mint authority (`REVOKE_MINT_AUTHORITY=false`). A revoked mint authority can never be restored.

- [ ] You have written down the total-supply policy before launch; “we can mint later” is not a policy.
- [ ] The authority keypair is stored separately from the deployment payer, with mode `0600`.
- [ ] The authority is a **single keypair**, not a Squads vault or hardware wallet; `mint-more` refuses anything else. For a Squads v4 vault authority, use section 11 instead. Hardware wallets still need an external signing workflow.
- [ ] You have announced the inflation amount, recipient, and total-supply cap through an official channel before sending.
- [ ] You have run `npm run mint:more -- ...` without `--confirm` and reviewed the printed before/after supply and destination ATA.
- [ ] The on-chain mint authority equals the loaded authority pubkey, and the mint decimals match the deployment state.
- [ ] `--max-supply` is set to a value you are willing to defend publicly.
- [ ] For mainnet, `I_MEAN_MAINNET=yes` is set only for this run, and `--confirm` is intentional.
- [ ] After sending, you re-read supply and recipient balance with a second RPC or explorer.
- [ ] You saved `logs/mint-more-<timestamp>.json`, the transaction signature, and the new supply in the project archive.
- [ ] You did not publish the authority keypair, RPC API key, or a raw custom RPC URL.

Example preflight:

```bash
npm run mint:more -- \
  --state deployments/mainnet-beta-....json \
  --to <recipient-wallet> \
  --amount 100000 \
  --keypair ./authority.json \
  --max-supply 1100000000
```

Only add `--confirm` (and `I_MEAN_MAINNET=yes`) after the plan is approved.

## 11. Optional: Squads v4 multisig inflation with `squads-mint`

Use this path when the mint authority is a Squads v4 vault PDA. It is the only supported way to inflate from a multisig; `mint-more` is single-key only. A revoked mint authority can never be restored.

### Before the proposal

- [ ] You have written and published the total-supply policy, the inflation amount, the recipient, and the max supply.
- [ ] The mint authority is the Squads vault PDA, and the multisig members/threshold are what you expect.
- [ ] The recipient wallet is correct; you have checked it character-by-character or by QR code.
- [ ] The destination ATA either exists or its creation by `propose` is explicitly approved.
- [ ] Member keypairs are separate, mode `0600`, and not stored in the repository or a chat.
- [ ] The payer has at least `0.02 SOL` for proposal and ATA rent plus fees.
- [ ] You have run `npm run squads:mint -- status ...` and reviewed the multisig, vault, mint, supply, and next transaction index.
- [ ] You have run `propose` without `--confirm`, and reviewed the mint, destination ATA, amount, supply before/after, and max supply.
- [ ] The proposal is reviewed by the required humans; each member independently checks the proposal before approving.
- [ ] For mainnet, `I_MEAN_MAINNET=yes` is set only for the run and the RPC genesis hash is mainnet.
- [ ] You have saved the audit log, transaction signature, proposal PDA, and transaction index.

### Proposal and approvals

```bash
# 1. Read-only preflight.
npm run squads:mint -- propose \
  --multisig <multisig-pda> \
  --mint <mint> \
  --to <recipient-wallet> \
  --amount 100000 \
  --max-supply 1100000000 \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --mainnet

# 2. Review, then add --confirm (and I_MEAN_MAINNET=yes) to send.
I_MEAN_MAINNET=yes RPC_URL=https://your-mainnet-rpc.example \
  npm run squads:mint -- propose \
  --multisig <multisig-pda> \
  --mint <mint> \
  --to <recipient-wallet> \
  --amount 100000 \
  --max-supply 1100000000 \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --mainnet \
  --confirm

# 3. Each member approves independently.
I_MEAN_MAINNET=yes RPC_URL=https://your-mainnet-rpc.example \
  npm run squads:mint -- approve \
  --multisig <multisig-pda> \
  --transaction-index <n> \
  --keypair ./member-a.json \
  --payer ./payer.json \
  --mainnet \
  --confirm
```

### Execution and verification

- [ ] The proposal status is `Approved`; the approvals are the members you expect.
- [ ] You have decoded the proposal with `status --transaction-index <n>` and confirmed exactly one SPL `mintTo` from the vault to the intended ATA for the intended amount.
- [ ] There is no address lookup table in the vault transaction.
- [ ] You have run `execute` and it reported the exact supply delta and destination balance delta.
- [ ] The mint authority is still the vault; freeze authority and decimals are unchanged.
- [ ] You verified the new supply with a second RPC or explorer before announcing it.
- [ ] You saved the `logs/squads-mint-<timestamp>.json` audit record and all signatures.
- [ ] You did not publish any private key, RPC API key, or raw custom RPC URL.

After a deliberate inflation, verify with the relaxed supply policy:

```bash
RPC_URL=https://your-mainnet-rpc.example \
  npm run verify -- deployments/mainnet-beta-....json --expected-supply 1100000
```

`--allow-supply-increase` is acceptable only when you intentionally do not want to pin the exact final total. Both modes still check authorities, owner, decimals, metadata, and recorded transactions.

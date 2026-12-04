## Summary

<!-- What changed, and why? -->

## Safety impact

- [ ] No secret, keypair, `.env`, RPC credential, or deployment state is added to git.
- [ ] Token identity changes are made in `token.config.json`, then regenerated with `npm run metadata:build`.
- [ ] Mainnet behavior is still gated by `--confirm`, `I_MEAN_MAINNET=yes`, and a verified genesis hash.
- [ ] Deployment state remains append-only / per-run and never overwrites an existing record.
- [ ] RPC credentials remain redacted from state files and logs.

## Verification

- [ ] `npm run metadata:check`
- [ ] `npm run check`
- [ ] `npm test`
- [ ] If the Metaplex `.so` is available: `npm run smoke:bankrun`
- [ ] If this changes the chain adapter: `npm run smoke:local`

## Notes for reviewers

<!-- Anything confusing, risky, or intentionally deferred? -->

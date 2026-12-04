# Contributing

Thanks for helping make this deployment tool safer.

## Before opening a PR

```bash
npm ci
npm run metadata:check
npm run check
npm test
```

If you change anything under `src/`, add or update tests. The engine has a fake-chain harness; use it for state-machine behavior. Use bankrun for real instruction/account encoding.

If you change `token.config.json`:

```bash
npm run metadata:build
npm run metadata:check
```

Commit both the config and the regenerated `metadata/token.json`. Do not hand-edit generated metadata.

## Design rules

- Keep token identity in `token.config.json`; do not add a second source of truth.
- Keep `.env` for deployment parameters and secrets only.
- Do not store private keys, seed phrases, or RPC API keys in state files or logs.
- Keep deployment steps in `src/deploy/engine.js`; CLI code should stay thin.
- Do not weaken the mainnet gate without a written threat-model change.
- Do not blindly apply `npm audit fix`; it suggests breaking downgrades in the Solana dependency chain.
- Prefer plain JavaScript and `node:test`; avoid adding frameworks for this small codebase.

## Commit messages

Use a short conventional prefix when it fits:

```text
feat: add metadata preflight
fix: reject redacted RPC during verification
docs: clarify mainnet checklist
test: cover resumed mint supply
chore: update CI
```

## Security issues

Do not report secrets or exploitable details in a public issue. See [SECURITY.md](SECURITY.md).

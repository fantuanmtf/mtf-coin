import { getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';

/**
 * Derive the canonical associated token account for a mint and owner.
 *
 * `allowOwnerOffCurve` must stay enabled: multisig vaults, program PDAs, and
 * other off-curve owners are legitimate token holders. Without it,
 * getAssociatedTokenAddressSync throws TokenOwnerOffCurveError before the
 * account can even be derived.
 */
export function deriveAssociatedTokenAddress({ mint, owner }) {
  return getAssociatedTokenAddressSync(
    new PublicKey(mint),
    new PublicKey(owner),
    true,
  );
}

import fs from 'node:fs';
import { Keypair } from '@solana/web3.js';

const out = process.argv[2] || 'keypair.json';

if (fs.existsSync(out)) {
  console.error(`Refusing to overwrite existing file: ${out}`);
  process.exit(1);
}

const keypair = Keypair.generate();
fs.writeFileSync(out, `${JSON.stringify(Array.from(keypair.secretKey))}\n`, { mode: 0o600 });

console.log(`Public key: ${keypair.publicKey.toBase58()}`);
console.log(`Secret key: ${out} (mode 600)`);
console.log('');
console.log('Fund this address with SOL before deploying. Keep the file private.');

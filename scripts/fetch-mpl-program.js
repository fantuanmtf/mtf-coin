import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, PublicKey } from '@solana/web3.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const METAPLEX_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
const RPC_URL = process.env.MAINNET_RPC_URL || 'https://solana-rpc.publicnode.com';
const OUT_DIR = path.join(ROOT, '.local');
const OUT_SO = path.join(OUT_DIR, 'mpl_token_metadata.so');

fs.mkdirSync(OUT_DIR, { recursive: true });

const connection = new Connection(RPC_URL, 'confirmed');
console.log(`Fetching ${METAPLEX_PROGRAM_ID.toBase58()} from ${RPC_URL}`);

const programAccount = await connection.getAccountInfo(METAPLEX_PROGRAM_ID);
if (!programAccount) throw new Error('Metaplex program account not found');
console.log(`Program account: ${programAccount.data.length} bytes, owner ${programAccount.owner.toBase58()}`);

const programDataAddress = new PublicKey(programAccount.data.subarray(4, 36));
console.log(`ProgramData account: ${programDataAddress.toBase58()}`);

const programData = await connection.getAccountInfo(programDataAddress);
if (!programData) throw new Error('ProgramData account not found');
console.log(`ProgramData: ${programData.data.length} bytes`);

const elfMagic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const elfOffset = programData.data.indexOf(elfMagic);
if (elfOffset < 0) throw new Error('ELF magic not found in ProgramData account');

const elf = programData.data.subarray(elfOffset);
fs.writeFileSync(OUT_SO, elf);
console.log(`Wrote ${OUT_SO} (${elf.length} bytes, ELF offset ${elfOffset})`);

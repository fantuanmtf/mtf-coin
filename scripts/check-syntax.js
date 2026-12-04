import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set([
  '.git',
  '.local',
  '.planning',
  'coverage',
  'dist',
  'logs',
  'node_modules',
]);
const CHECK_DIRS = ['src', 'scripts', 'test'];
const files = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(path.join(dir, entry.name));
    }
  }
}

for (const dir of CHECK_DIRS) {
  const absolute = path.join(ROOT, dir);
  if (fs.existsSync(absolute)) walk(absolute);
}

files.sort();

for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

console.log(`syntax OK (${files.length} files)`);

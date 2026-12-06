import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const from = resolve(pkgRoot, 'src/server/db/migrations');
const to = resolve(pkgRoot, 'dist/server/migrations');

if (!existsSync(from)) {
  console.error(`[copy-migrations] source not found: ${from}`);
  process.exit(1);
}

mkdirSync(to, { recursive: true });
cpSync(from, to, { recursive: true });
console.log(`[copy-migrations] ${from} -> ${to}`);

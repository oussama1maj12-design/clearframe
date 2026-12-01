// One-command browser test:  npm run test:e2e   (needs: npm install && npx playwright install chromium)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const dir = mkdtempSync(path.join(tmpdir(), 'clearframe-e2e-'));
const here = path.dirname(new URL(import.meta.url).pathname);
execFileSync('node', [path.join(here, 'make-fixtures.mjs'), dir], { stdio: 'inherit' });
execFileSync('node', [path.join(here, 'browser.test.mjs'), dir, path.join(dir, 'out')], { stdio: 'inherit' });
console.log(`Screenshots and downloaded files are in ${path.join(dir, 'out')}`);

// Writes the nginx variable $csp_script_hashes: the SHA-256 of every inline script in the pages of
// the static export, for the Content-Security-Policy (CSP Level 3, "hash-source"). Next.js inlines
// the data of each page in <script> elements; without their hashes the policy would need
// 'unsafe-inline', which lets any injected script run. Run after `next build`.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(app, 'out');
const target = join(app, 'build', 'csp-script-hashes.conf');

function pages(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return pages(path);
    return entry.name.endsWith('.html') ? [path] : [];
  });
}

const hashes = new Set();
for (const page of pages(out)) {
  const html = readFileSync(page, 'utf8');
  // Inline scripts: a <script> element without a src attribute; its text is hashed as it is.
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (/\bsrc\s*=/.test(attributes) || body.length === 0) continue;
    hashes.add(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
}
if (hashes.size === 0) throw new Error(`no inline script found in ${out}: was the export built?`);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `set $csp_script_hashes "${[...hashes].sort().join(' ')}";\n`);
console.log(`csp: ${hashes.size} inline script hashes -> ${target}`);

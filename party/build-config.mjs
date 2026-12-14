// Vercel build step: writes party/config.js from the project's environment variables,
// so the Supabase URL and publishable key live in Vercel settings, not in git.
// Without the variables (a local checkout) it leaves any existing config.js alone.
import { writeFileSync } from 'node:fs';

const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_KEY;
if (!url || !key) {
  // the game shares this deploy, so a missing variable only warns; the party page then says it is not set up
  console.warn('party/build-config: WARNING SUPABASE_URL or SUPABASE_KEY not set, config.js not written');
  process.exit(0);
}
// a legacy JWT key carries its role in the payload; anything but anon is a secret
const jwtRole = key.startsWith('eyJ') ? (() => { try { return JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).role; } catch { return '?'; } })() : null;
if (key.startsWith('sb_secret_') || (jwtRole !== null && jwtRole !== 'anon')) {
  console.error('party/build-config: refusing a secret key; use the publishable (anon) key');
  process.exit(1);
}
// catch swapped or mistyped values here rather than as a broken page
if (!/^https:\/\/[^\s/]+\/?$/.test(url)) {
  console.error(`party/build-config: SUPABASE_URL must look like https://<ref>.supabase.co${/^(sb_|eyJ)/.test(url) ? ' (it holds a key: are URL and KEY swapped?)' : ''}`);
  process.exit(1);
}
if (!key.startsWith('sb_publishable_') && jwtRole !== 'anon') {
  console.error(`party/build-config: SUPABASE_KEY must be a publishable key (sb_publishable_...)${/^https?:/.test(key) ? ' (it holds a URL: are URL and KEY swapped?)' : ''}`);
  process.exit(1);
}
writeFileSync(new URL('./config.js', import.meta.url),
  `export const SUPABASE_URL = ${JSON.stringify(url)};\nexport const SUPABASE_KEY = ${JSON.stringify(key)};\n`);
console.log('party/build-config: wrote party/config.js');

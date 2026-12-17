// Runs on Vercel at build time. Writes public/config.js from environment
// variables so no keys are stored in the repository.
// Accepts the names set by hand or by Supabase's Vercel integration.
import { writeFileSync } from 'node:fs';

// Fallback values for this project. The publishable key is public by design;
// the database rules in supabase/migrations keep the data private.
const DEFAULT_URL = 'https://ralwsymrxrxwlwrmywap.supabase.co';
const DEFAULT_KEY = 'sb_publishable_3VW657iv7K4W1-A9BrmyQA_UXhyIelk';

const pick = (...names) => names.map((n) => process.env[n]).find((v) => v && v.trim())?.trim();

const url = pick('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL') || DEFAULT_URL;
const key = pick(
  'SUPABASE_PUBLISHABLE_KEY', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
) || DEFAULT_KEY;

if (!url || !key) {
  console.error('Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) in Vercel environment variables.');
  process.exit(1);
}

// Refuse a secret key: it would be visible to anyone who opens the site.
const isSecret = key.startsWith('sb_secret_') || (() => {
  try { return JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).role === 'service_role'; }
  catch { return false; }
})();
if (isSecret) {
  console.error('That is a SECRET / service_role key. Use the publishable (anon) key instead.');
  process.exit(1);
}

const currency = process.env.CURRENCY || 'Nu.';
const lowStock = Number(process.env.LOW_STOCK || 5);

writeFileSync('public/config.js', `// Generated at build time by scripts/build-config.mjs
export const SUPABASE_URL = ${JSON.stringify(url)};
export const SUPABASE_KEY = ${JSON.stringify(key)};
export const CURRENCY = ${JSON.stringify(currency)};
export const LOW_STOCK = ${lowStock};
`);
console.log('Wrote public/config.js for', url);

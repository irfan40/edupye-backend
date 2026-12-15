#!/usr/bin/env node
/**
 * Credential scan for git-tracked files and new files not yet ignored. No dependencies.
 * Prints file:line and the kind of match only, never the matched value. Exits 1 when anything is found.
 *
 *   node scripts/scan-credentials.mjs
 *
 * A line can be excused with a trailing comment containing "credential-scan: allow" (for documented fakes).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const RULES = [
  ['AWS access key id', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['AWS secret access key', /aws_?secret_?access_?key\s*[:=]\s*['"]?[A-Za-z0-9/+]{40}\b/i],
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ['database URI with a password', /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis):\/\/[^\s:/@'"`]+:[^\s@/'"`$<{]{3,}@/i],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['live payment key', /\b(?:sk_live_|rk_live_|rzp_live_)[0-9A-Za-z]{10,}/],
  ['Slack token', /\bxox[abposr]-[0-9A-Za-z-]{10,}/],
  ['GitHub token', /\bgh[pousr]_[0-9A-Za-z]{36,}\b/],
  ['signed JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/],
  ['hard-coded secret assignment', /\b[A-Z0-9_]*(?:SECRET|PASSWORD|API_KEY|ACCESS_TOKEN|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*['"][^'"\s$`{]{12,}['"]/],
];
const SKIP = /(^|\/)(node_modules|dist|build|coverage|test-results)\/|package-lock\.json$|\.(png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|eot|mp[34]|zip|gz|svg)$/i;
const ENV_FILE = /(^|\/)\.env(\.[^/]*)?$/;
const ENV_OK = /\.(example|sample|template)$/;

const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const findings = [];
for (const file of files) {
  if (ENV_FILE.test(file) && !ENV_OK.test(file)) findings.push(`${file}: environment file is committed`);
  if (SKIP.test(file)) continue;
  let text;
  try {
    if (statSync(file).size > 2_000_000) continue;
    text = readFileSync(file, 'utf8');
  } catch {
    continue; // deleted in the working tree
  }
  if (text.includes('\0')) continue; // binary
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.includes('credential-scan: allow')) return;
    for (const [kind, re] of RULES) if (re.test(line)) findings.push(`${file}:${i + 1}: ${kind}`);
  });
}

if (findings.length) {
  console.error(`Credential scan: ${findings.length} finding(s). Values are not printed.\n${findings.join('\n')}`);
  process.exit(1);
}
console.log(`Credential scan: ${files.length} tracked files, nothing found.`);

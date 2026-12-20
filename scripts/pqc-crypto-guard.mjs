import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const widgets =
  'apps/mobile/modules/home-widget-refresh/android/src/main/java/com/kilocode/homewidgetrefresh';

// One entry per legacy occurrence. Delete the matching entry in the same PR as the remediation.
const baseline = [
  'PQC-028 SHA-1 apps/web/src/components/ImpactIdentify.tsx',
  'PQC-028 SHA-1 apps/web/src/lib/ai-attribution-service.ts',
  'PQC-028 SHA-1 apps/web/src/lib/impact/index.ts',
  'PQC-028 SHA-1 apps/web/src/lib/user/deletion-queue/substack-totp.ts',
  'PQC-028 SHA-1 services/sandbox-egress/src/websocket-at-address.ts',
  'PQC-031 SHA-1 packages/db/src/operation-ledger.ts',
  'PQC-031 MD5 apps/web/src/app/admin/components/UserAdmin/UserAdminAccountInfo.tsx',
  'PQC-031 MD5 apps/web/src/lib/cloud-agent/workspace-read-model-queries.ts',
  'PQC-031 MD5 apps/web/src/lib/code-indexing/milvus-storage.ts',
  'PQC-031 MD5 apps/web/src/lib/organizations/sales-demo.ts',
  `PQC-044 key-size ${widgets}/HomeWidgetStore.kt`,
  `PQC-036 key-size ${widgets}/HomeWidgetUts.kt`,
  'PQC-007 ALB services/github-egress/deploy/aws/template.egress.json',
];

const rules = [
  ['MD5', /\bcreate(?:Hash|Hmac)\s*\(\s*['"`]md5['"`]/gi],
  ['SHA-1', /\b(?:subtle\s*\.\s*digest|create(?:Hash|Hmac))\s*\(\s*['"`]sha-?1['"`]/gi],
  ['ALB', /ELBSecurityPolicy-TLS13-1-2-(?![\w-]*PQ-)/g],
  ['P-256', /ec_paramgen_curve:P-256/g],
  ['key-size', /\bKeyGenParameterSpec\s*\.\s*Builder\s*\(/g],
];

function isCompliantKeyGenChain(chain) {
  const isRsa = /\b(?:RSAKeyGenParameterSpec|SIGNATURE_PADDING_RSA_|ENCRYPTION_PADDING_RSA_)\b/.test(
    chain
  );
  if (isRsa) {
    const sizeMatch =
      chain.match(/\.\s*setKeySize\s*\(\s*(\d+)\s*\)/) ??
      chain.match(/\bRSAKeyGenParameterSpec\s*\(\s*(\d+)\b/);
    return sizeMatch !== null && Number(sizeMatch[1]) >= 3072;
  }
  const isEc = /\b(?:ECGenParameterSpec|PURPOSE_AGREE_KEY|PURPOSE_SIGN)\b/.test(chain);
  if (isEc) {
    return (
      /\bECGenParameterSpec\s*\(\s*["']secp384r1["']\s*\)/.test(chain) ||
      /\.\s*setKeySize\s*\(\s*384\s*\)/.test(chain)
    );
  }
  return /\.\s*setKeySize\s*\(\s*(?:256|[A-Za-z0-9_.]*AES_KEY_SIZE_BITS)\s*\)/.test(chain);
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    for (const [name, pattern] of rules) {
      for (const match of source.matchAll(pattern)) {
        if (name === 'key-size') {
          const [chain] = source
            .slice(match.index + match[0].length)
            .split(/\.\s*build\s*\(|KeyGenParameterSpec|;/, 1);
          if (isCompliantKeyGenChain(chain)) continue;
        }
        const key = `${name} ${path}`;
        const index = remaining.findIndex(entry => entry.endsWith(` ${key}`));
        if (index === -1) {
          const line = source.slice(0, match.index).split('\n').length;
          errors.push(`Unwaived ${key}:${line}`);
        } else {
          remaining.splice(index, 1);
        }
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

export function* trackedSources(root = fileURLToPath(new URL('../', import.meta.url))) {
  // Git filters binaries and unrelated files before Node reads any contents.
  const paths = execFileSync(
    'git',
    [
      'grep',
      '-IlzE',
      'createHash|createHmac|subtle|KeyGenParameterSpec|ELBSecurityPolicy|ec_paramgen_curve',
      '--',
      '.',
      ':!dev',
      ':!services/kiloclaw',
    ],
    { cwd: root, encoding: 'utf8' }
  );
  for (const path of paths.split('\0')) {
    if (!path || path === 'scripts/pqc-crypto-guard.mjs') continue;
    if (/(^|\/)(__)?(tests?|fixtures?|docs|specs?)(__)?\/|\.(test|spec)\.|\.mdx?$/i.test(path)) {
      continue;
    }
    yield [path, readFileSync(join(root, path), 'utf8')];
  }
}

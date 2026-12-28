import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_ACCOUNT_ID as CONTRACT_DEV_ACCOUNT_ID } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  DEV_ACCOUNT_ID,
  DEV_AUTHORITY_FIXTURE_PATH,
  DEV_FEED_STOP_PATH,
  DEV_ISSUANCE_OUTBOX_PATH,
  DEV_MAIL_PATH,
  DEV_MANAGER_WRITE_PATH,
  DEV_NOTICES_CREDENTIAL_PATH,
  DEV_NOTICES_DISPATCH_PATH,
  DEV_NOTICES_OUTBOX_PATH,
  DEV_NOTICES_PATH,
  DEV_NOTICES_SWEEP_PATH,
  DEV_ROTATION_PATH,
  DEV_SIGN_PATH,
  DEV_TICKET_REDEEM_PATH,
} from '../../src/dev-paths';
import { importClosure } from './import-graph';

const SERVICE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = (path: string) => join(SERVICE_DIR, 'src', path);
const script = (name: string) => join(SERVICE_DIR, 'scripts', name);

const ROUTE_CONSTANTS = {
  DEV_SIGN_PATH,
  DEV_FEED_STOP_PATH,
  DEV_MAIL_PATH,
  DEV_AUTHORITY_FIXTURE_PATH,
  DEV_TICKET_REDEEM_PATH,
  DEV_MANAGER_WRITE_PATH,
  DEV_ROTATION_PATH,
  DEV_ISSUANCE_OUTBOX_PATH,
  DEV_NOTICES_PATH,
  DEV_NOTICES_OUTBOX_PATH,
  DEV_NOTICES_DISPATCH_PATH,
  DEV_NOTICES_CREDENTIAL_PATH,
  DEV_NOTICES_SWEEP_PATH,
} as const;

const ALL_DEV_CONSTANTS = ['DEV_ACCOUNT_ID', ...Object.keys(ROUTE_CONSTANTS)] as const;

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'case',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'do',
  'else',
  'yield',
  'await',
]);

/** Removes comments so checks only inspect executable source. */
function stripComments(text: string): string {
  let output = '';
  let index = 0;
  let regexAllowed = true;
  while (index < text.length) {
    const char = text.charAt(index);
    const next = text.charAt(index + 1);
    if (char === "'" || char === '"' || char === '`') {
      output += char;
      index++;
      while (index < text.length) {
        const current = text.charAt(index);
        output += current;
        index++;
        if (current === '\\') {
          if (index < text.length) {
            output += text.charAt(index);
            index++;
          }
        } else if (current === char) {
          break;
        }
      }
      regexAllowed = false;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text.charAt(index) !== '\n') index++;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (
        index < text.length &&
        !(text.charAt(index) === '*' && text.charAt(index + 1) === '/')
      ) {
        index++;
      }
      index += 2;
      continue;
    }
    if (char === '/' && regexAllowed) {
      output += char;
      index++;
      let inCharacterClass = false;
      while (index < text.length) {
        const current = text.charAt(index);
        output += current;
        index++;
        if (current === '\\') {
          if (index < text.length) {
            output += text.charAt(index);
            index++;
          }
        } else if (current === '\n') {
          break;
        } else if (current === '[') {
          inCharacterClass = true;
        } else if (current === ']') {
          inCharacterClass = false;
        } else if (current === '/' && !inCharacterClass) {
          break;
        }
      }
      regexAllowed = false;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      let word = '';
      while (index < text.length && /[A-Za-z0-9_$]/.test(text.charAt(index))) {
        word += text.charAt(index);
        index++;
      }
      output += word;
      regexAllowed = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }
    output += char;
    index++;
    if (!/\s/.test(char)) {
      regexAllowed = !/[A-Za-z0-9_$)\]]/.test(char);
    }
  }
  return output;
}

const MIGRATED_SCRIPTS = [
  'oauth-e2e.ts',
  'feed-e2e.ts',
  'pat-e2e.ts',
  'subjects-e2e.ts',
  'notices-e2e.ts',
  'issuance-receipts-e2e.ts',
  'dev-stack-proof.ts',
  'bff-e2e.ts',
  'credential-removal-e2e.ts',
  'signin-e2e.ts',
  'manager-auth-e2e.ts',
];

describe('the development fixture paths module', () => {
  it('is free of Cloudflare Workers-only imports', () => {
    const files = importClosure(source('dev-paths.ts'));
    expect(files.size).toBeGreaterThan(0);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toMatch(/\bfrom\s+['"]cloudflare:/);
      expect(text, file).not.toMatch(/\bimport\s*\(\s*['"]cloudflare:/);
      expect(text, file).not.toMatch(/\bimport\s+['"]cloudflare:/);
    }
  });

  it('is reached only from the development entry, never from the deployed entry', () => {
    const paths = source('dev-paths.ts');
    expect(importClosure(source('index.ts')).has(paths)).toBe(false);
    expect(importClosure(source('dev-index.ts')).has(paths)).toBe(true);
  });

  it('keeps the canonical development fixture account and route values', () => {
    expect(DEV_ACCOUNT_ID).toBe(CONTRACT_DEV_ACCOUNT_ID);
    expect(DEV_ACCOUNT_ID).toBe('dev:uts-local');
    expect(DEV_SIGN_PATH).toBe('/__dev/sign');
    expect(DEV_FEED_STOP_PATH).toBe('/__dev/feed/stop');
    expect(DEV_MAIL_PATH).toBe('/__dev/mail');
    expect(DEV_AUTHORITY_FIXTURE_PATH).toBe('/__dev/authority/organizations');
    expect(DEV_TICKET_REDEEM_PATH).toBe('/__dev/tickets/redeem');
    expect(DEV_MANAGER_WRITE_PATH).toBe('/__dev/manager/write');
    expect(DEV_ROTATION_PATH).toBe('/__dev/rotation');
    expect(DEV_ISSUANCE_OUTBOX_PATH).toBe('/__dev/credential-issuance');
    expect(DEV_NOTICES_PATH).toBe('/__dev/notices');
    expect(DEV_NOTICES_OUTBOX_PATH).toBe('/__dev/notices/outbox');
    expect(DEV_NOTICES_DISPATCH_PATH).toBe('/__dev/notices/dispatch');
    expect(DEV_NOTICES_CREDENTIAL_PATH).toBe('/__dev/notices/credential');
    expect(DEV_NOTICES_SWEEP_PATH).toBe('/__dev/notices/sweep');
  });

  it('re-exports every development constant from dev.ts without duplicating values', () => {
    const devSource = readFileSync(source('dev.ts'), 'utf8');
    const reexport = /export\s*\{([^}]*)\}\s*;/.exec(devSource)?.[1] ?? '';
    for (const name of ALL_DEV_CONSTANTS) {
      expect(reexport, name).toContain(name);
    }
    const names = ALL_DEV_CONSTANTS.join('|');
    const devCode = stripComments(devSource);
    expect(devCode).not.toMatch(new RegExp(`\\b(?:const|let|var)\\s+(?:${names})\\b`));
    expect(devCode).not.toMatch(new RegExp(`\\b(?:${names})\\b\\s*=(?!=)`));
  });

  it('drives the development notice handler from the same constants', () => {
    const noticesCode = stripComments(readFileSync(source('dev-notices.ts'), 'utf8'));
    expect(noticesCode).toMatch(/from\s+['"]\.\/dev-paths['"]/);
    const handlerCode = noticesCode.replace(/import\s[\s\S]*?from\s+['"][^'"]+['"];?/g, '');
    for (const name of [
      'DEV_NOTICES_PATH',
      'DEV_NOTICES_OUTBOX_PATH',
      'DEV_NOTICES_DISPATCH_PATH',
      'DEV_NOTICES_CREDENTIAL_PATH',
      'DEV_NOTICES_SWEEP_PATH',
    ]) {
      expect(handlerCode, name).toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(handlerCode).not.toMatch(/\/__dev\b/);
  });

  it('is the source of the migrated end-to-end scripts', () => {
    for (const name of MIGRATED_SCRIPTS) {
      const text = stripComments(readFileSync(script(name), 'utf8'));
      expect(text, name).toContain("from '../src/dev-paths'");
      expect(text, name).not.toMatch(/['"`]dev:uts-local['"`]/);
      expect(text, name).not.toMatch(/\/__dev\b/);
    }
  });

  it('keeps end-to-end scripts on canonical uts-contracts literals', () => {
    const canonicalLiteral =
      /(['"`])(?:event-service:events\.subscribe|kilo-cli|uts|uts:accounts\.read|\/internal\/accounts\/check)\1/;
    for (const name of ['dev-stack-proof.ts', 'notices-e2e.ts', 'feed-https-e2e.ts']) {
      const text = stripComments(readFileSync(script(name), 'utf8'));
      expect(text, name).not.toMatch(canonicalLiteral);
    }
  });

  it('keeps comment stripping in sync across regex literals containing quotes', () => {
    const text = [
      'const confirmation = /name="confirmation" value="([^"]+)"/.exec(html);',
      '// DEV_SIGN_PATH = 1',
      'const url = "https://example.test/path";',
      'const literal = "// not a comment";',
      'const path = "/__dev/sign";',
      'const ratio = total / count / 2;',
      '/* DEV_MAIL_PATH = 2 */',
    ].join('\n');
    const stripped = stripComments(text);
    expect(stripped).toContain('"https://example.test/path"');
    expect(stripped).toContain('"// not a comment"');
    expect(stripped).toContain('"/__dev/sign"');
    expect(stripped).not.toContain('DEV_SIGN_PATH = 1');
    expect(stripped).not.toContain('DEV_MAIL_PATH = 2');
  });
});

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SERVICE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = (name: string) => join(SERVICE_DIR, 'scripts', name);

function stripComments(text: string): string {
  let output = '';
  let index = 0;
  let regexAllowed = true;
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

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function forbiddenPattern(literal: string): RegExp {
  const escaped = escapeRegex(literal);
  if (literal.startsWith('/')) return new RegExp(escaped);
  return new RegExp(`["'\`]${escaped}["'\`]`);
}

type MigratedScript = { constants: readonly string[]; literals: readonly string[] };

const MIGRATED_SCRIPTS: Record<string, MigratedScript> = {
  'dev-stack-proof.ts': {
    constants: [
      'EVENT_SERVICE_SUBSCRIBE_SCOPE',
      'KILO_CLI_CLIENT_ID',
      'UTS_ACCOUNT_AUDIENCE',
      'UTS_ACCOUNT_CHECK_PATH',
      'UTS_ACCOUNT_CHECK_SCOPE',
    ],
    literals: [
      'kilo-cli',
      'event-service:events.subscribe',
      'uts',
      'uts:accounts.read',
      '/internal/accounts/check',
    ],
  },
  'bff-e2e.ts': {
    constants: ['KILO_WEB_CLIENT_ID', 'UTS_ACCOUNT_AUDIENCE', 'KILO_API_PROFILE_READ_SCOPE'],
    literals: ['kilo-web', 'uts', 'kilo-api:profile.read'],
  },
  'clients-e2e.ts': {
    constants: [
      'UTS_ACCOUNT_AUDIENCE',
      'KILO_MCP_AUDIENCE',
      'UTS_TOKEN_EXCHANGE_ACTOR',
      'UTS_TOKEN_EXCHANGE_STS_SCOPE',
      'KILO_API_PROFILE_READ_SCOPE',
    ],
    literals: ['uts', 'kilo-mcp', 'uts:token-exchange', 'kilo-api:profile.read'],
  },
  'credential-removal-e2e.ts': {
    constants: ['UTS_SUBJECT_OPERATIONS_PATH_PREFIX', 'UTS_SUBJECT_OPERATIONS'],
    literals: ['/internal/subjects/revoke', 'uts:subjects.revoke'],
  },
  'feed-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID', 'KILO_API_PROFILE_READ_SCOPE'],
    literals: ['kilo-cli', 'kilo-api:profile.read'],
  },
  'feed-https-e2e.ts': {
    constants: ['UTS_ACCOUNT_AUDIENCE'],
    literals: ['uts'],
  },
  'issuance-receipts-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID', 'KILO_API_PROFILE_READ_SCOPE', 'UTS_PATS_MANAGE_SCOPE'],
    literals: ['kilo-cli', 'kilo-api:profile.read', 'uts:pats.manage'],
  },
  'keyset-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID'],
    literals: ['kilo-cli'],
  },
  'notices-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID', 'EVENT_SERVICE_SUBSCRIBE_SCOPE'],
    literals: ['kilo-cli', 'event-service:events.subscribe'],
  },
  'oauth-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID', 'KILO_API_PROFILE_READ_SCOPE', 'UTS_PATS_MANAGE_SCOPE'],
    literals: ['kilo-cli', 'kilo-api:profile.read', 'uts:pats.manage'],
  },
  'pat-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID', 'UTS_BOT_KEYS_MANAGE_SCOPE', 'UTS_PATS_MANAGE_SCOPE'],
    literals: ['kilo-cli', 'uts:bot-keys.manage', 'uts:pats.manage'],
  },
  'relay-e2e.ts': {
    constants: ['KILO_CLI_CLIENT_ID'],
    literals: ['kilo-cli'],
  },
  'subjects-e2e.ts': {
    constants: [
      'KILO_CLI_CLIENT_ID',
      'KILO_MOBILE_CLIENT_ID',
      'UTS_PATS_MANAGE_SCOPE',
      'NOTIFICATIONS_BADGES_READ_SCOPE',
    ],
    literals: ['kilo-cli', 'kilo-mobile', 'uts:pats.manage', 'notifications:badges.read'],
  },
};

describe('the migrated UTS end-to-end scripts', () => {
  for (const [name, { constants, literals }] of Object.entries(MIGRATED_SCRIPTS)) {
    it(`${name} imports canonical contract constants instead of literals`, () => {
      const text = stripComments(readFileSync(script(name), 'utf8'));
      expect(text, name).toMatch(/from\s+['"]@kilocode\/uts-contracts['"]/);
      const code = text.replace(/import\s[\s\S]*?from\s+['"][^'"]+['"];?/g, '');
      for (const constant of constants) {
        expect(code, `${name}: ${constant}`).toMatch(new RegExp(`\\b${constant}\\b`));
      }
      for (const literal of literals) {
        expect(code, `${name}: ${literal}`).not.toMatch(forbiddenPattern(literal));
      }
    });
  }
});

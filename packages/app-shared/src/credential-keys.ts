// Runtime-neutral credential-key classification shared by the web/mobile app
// packages and the server routing contracts. This module has no Node, DOM, or
// external dependencies so every consumer classifies key names identically.
//
// A key name is a credential key when one of its tokens is a credential word, or
// when a credential word inside a token is preceded immediately by a qualifier.
// Tokens split at separators, digits, and camelCase humps, so ordinary words that
// merely contain those letters stay intact.

const CREDENTIAL_KEY_WORDS = [
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'key',
  'keyid',
  'pass',
  'passkey',
  'passphrase',
  'passwd',
  'password',
  'pwd',
  'secret',
  'token',
];

// Words that do not begin ordinary English words, so an occurrence at the start
// of a token classifies the key even without a separator (`passwordhash`,
// `cookievalue`, `authorizationheader`).
const CREDENTIAL_PREFIX_WORDS: ReadonlySet<string> = new Set([
  'apikey',
  'authorization',
  'cookie',
  'credential',
  'passphrase',
  'passwd',
  'password',
  'pwd',
]);

// Ambiguous words that also begin ordinary English words (`tokenizer`, `passage`,
// `secretary`). They classify a token prefix only when the remainder names a stored
// value (`tokenvalue`, `tokenhash`, `passcode`, `secretvalue`).
const CREDENTIAL_VALUE_SUFFIX_PREFIX_WORDS: ReadonlySet<string> = new Set([
  'token',
  'pass',
  'secret',
]);
const CREDENTIAL_VALUE_SUFFIXES: ReadonlySet<string> = new Set(['value', 'hash', 'code']);

// A credential word that ends the token still names a credential when a product or
// vendor prefix precedes it (`mysqlpassword`, `mytoken`); generic words are excluded
// so `turnkey`, `monkey` and `hockey` stay ordinary.
const CREDENTIAL_SUFFIX_WORDS: ReadonlySet<string> = new Set([
  'apikey',
  'credential',
  'passphrase',
  'passwd',
  'password',
  'pwd',
  'secret',
  'token',
]);

// A vendor name joined directly to a short password word (`dbpass`, `pgpass`,
// `mongopass`) is a credential key only when the vendor is listed here, because a
// broader rule would also classify ordinary words that end in `pass`, such as
// `compass`. The list holds the products whose clients ship such a key name.
const CREDENTIAL_KEY_QUALIFIERS = [
  'access',
  'account',
  'api',
  'app',
  'auth',
  'client',
  'db',
  'encryption',
  'master',
  'mongo',
  'mssql',
  'mysql',
  'oracle',
  'pg',
  'postgres',
  'postgresql',
  'private',
  'public',
  'redis',
  'root',
  'secret',
  'service',
  'session',
  'signing',
  'sql',
  'subscription',
];
// A qualifier only counts when it ends immediately before a credential word, so
// the scan before each occurrence never needs more than the longest qualifier.
const CREDENTIAL_QUALIFIER_WINDOW = Math.max(
  ...CREDENTIAL_KEY_QUALIFIERS.map(qualifier => qualifier.length)
);

export function splitCredentialKeyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(token => token.length > 0);
}

export function isCredentialToken(token: string): boolean {
  const singular = token.endsWith('s') ? token.slice(0, -1) : token;
  if (CREDENTIAL_KEY_WORDS.some(word => word === token || word === singular)) return true;
  const candidateCount = singular === token ? 1 : 2;
  for (let pass = 0; pass < candidateCount; pass++) {
    const candidate = pass === 0 ? token : singular;
    for (const word of CREDENTIAL_KEY_WORDS) {
      for (
        let index = candidate.indexOf(word);
        index !== -1;
        index = candidate.indexOf(word, index + 1)
      ) {
        const end = index + word.length;
        if (index === 0) {
          if (CREDENTIAL_PREFIX_WORDS.has(word)) return true;
          if (
            CREDENTIAL_VALUE_SUFFIX_PREFIX_WORDS.has(word) &&
            CREDENTIAL_VALUE_SUFFIXES.has(candidate.slice(end))
          )
            return true;
        }
        if (CREDENTIAL_SUFFIX_WORDS.has(word) && end === candidate.length) return true;
        // A qualifier counts only when it ends immediately before the occurrence, so
        // the scan before each occurrence never needs more than the longest qualifier.
        const window = candidate.slice(Math.max(0, index - CREDENTIAL_QUALIFIER_WINDOW), index);
        if (CREDENTIAL_KEY_QUALIFIERS.some(qualifier => window.endsWith(qualifier))) return true;
      }
    }
  }
  return false;
}

export function isCredentialKeyName(key: string): boolean {
  return splitCredentialKeyTokens(key).some(isCredentialToken);
}

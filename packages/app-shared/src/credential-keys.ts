// Single source of truth for credential-key tokenization and classification.
// Used by briefing excerpt screening and provider-hint redaction. This module is
// dependency-free so it can be bundled into the mobile app without pulling in
// the server routing package.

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
// A credential word that ends the token still names a credential when a product or
// vendor prefix precedes it (`mysqlpassword`, `mytoken`); generic words are excluded
// so `turnkey`, `monkey` and `hockey` stay ordinary.
const CREDENTIAL_SUFFIX_WORDS = [
  'apikey',
  'credential',
  'passphrase',
  'passwd',
  'password',
  'pwd',
  'secret',
  'token',
];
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
// These words also begin common English words, so they count only as an exact
// token or a qualified occurrence, not at any token start. `token` keeps its
// prefix match except for its `tokeniz*` morphological derivatives.
const TOKEN_START_EXCLUDED_WORDS: Record<string, true> = { pass: true, key: true };

export function splitCredentialKeyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(token => token.length > 0);
}

export function isCredentialToken(token: string): boolean {
  const singular = token.endsWith('s') ? token.slice(0, -1) : token;
  if (CREDENTIAL_KEY_WORDS.some(word => word === token || word === singular)) return true;
  for (const word of CREDENTIAL_KEY_WORDS) {
    for (let index = token.indexOf(word); index !== -1; index = token.indexOf(word, index + 1)) {
      const rest = token.slice(index + word.length, index + word.length + 2);
      if (CREDENTIAL_SUFFIX_WORDS.includes(word) && (rest === '' || rest === 's')) return true;
      // A token that starts with an unambiguous credential word names a
      // credential key, unless the word begins ordinary words (`pass`, `key`) or
      // is a morphological derivative (`tokenizer`, `tokenize`, `tokenization`).
      if (
        index === 0 &&
        !TOKEN_START_EXCLUDED_WORDS[word] &&
        !(word === 'token' && token.startsWith('tokeniz'))
      )
        return true;
      // A qualifier counts only when it ends immediately before the occurrence, so
      // the scan before each occurrence never needs more than the longest qualifier.
      const window = token.slice(Math.max(0, index - CREDENTIAL_QUALIFIER_WINDOW), index);
      if (CREDENTIAL_KEY_QUALIFIERS.some(qualifier => window.endsWith(qualifier))) return true;
    }
  }
  return false;
}

export function isCredentialKeyName(key: string): boolean {
  return splitCredentialKeyTokens(key).some(isCredentialToken);
}

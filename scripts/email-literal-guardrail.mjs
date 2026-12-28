// Shared scanner for the email literal guardrail. Zero dependencies so it runs
// both in the no-install `repo-guards` CI job (scripts/email-literal-guardrail.test.mjs)
// and in the web Jest suite (apps/web/src/lib/email-literal-guardrail.test.ts).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mdx']);
const ALLOWED_EMAILS = new Set([
  'sales@kilocode.ai',
  'hi@app.kilocode.ai',
  'admin@kilocode.ai',
  'git@github.com',
  'git@gitlab.com',
]);
const PLACEHOLDER_DOMAINS = [
  'example.com',
  'example.co.uk',
  'example.test',
  'test.local',
  'admin.example.com',
  // Reserved non-deliverable TLD used for anonymized deleted-user addresses.
  'deleted.invalid',
];
// Google service accounts are non-human identifiers that never receive mail,
// so infrastructure code may name them directly.
const NON_DELIVERABLE_DOMAINS = ['.iam.gserviceaccount.com'];
const EXCLUDED_PATH_PARTS = new Set(['tests', 'scripts']);
const MAILGUN_ACCESS_PATTERNS = [
  /from ['"]mailgun\.js['"]/,
  /api\.mailgun\.net/,
  /messages\.create\s*\(/,
];
const SHARED_EMAIL_DEFINITION = 'packages/app-shared/src/support.ts';

function listProductionSourceFiles(dir, extensions = SOURCE_EXTENSIONS) {
  const entries = readdirSync(dir);
  const files = [];

  for (const entry of entries) {
    const path = join(dir, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      if (!EXCLUDED_PATH_PARTS.has(entry)) {
        files.push(...listProductionSourceFiles(path, extensions));
      }
      continue;
    }

    if (!extensions.has(extname(path))) continue;
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(path)) continue;
    files.push(path);
  }

  return files;
}

function listNonTestSourceFiles(dir) {
  const entries = readdirSync(dir);
  const files = [];

  for (const entry of entries) {
    const path = join(dir, entry);
    const stats = statSync(path);
    if (stats.isDirectory()) {
      files.push(...listNonTestSourceFiles(path));
      continue;
    }

    if (!SOURCE_EXTENSIONS.has(extname(path))) continue;
    if (path.endsWith('.test.ts') || path.endsWith('.test.tsx')) continue;
    files.push(path);
  }

  return files;
}

function isAllowedEmail(email) {
  const normalized = email.toLowerCase();
  if (ALLOWED_EMAILS.has(normalized)) return true;
  if (NON_DELIVERABLE_DOMAINS.some(domain => normalized.endsWith(domain))) return true;
  return PLACEHOLDER_DOMAINS.some(
    domain => normalized.endsWith(`@${domain}`) || normalized.endsWith(`.${domain}`)
  );
}

function sourceRoots(repositoryRoot) {
  return [join(repositoryRoot, 'apps/web/src'), join(repositoryRoot, 'packages/web-shared/src')];
}

export function productionSourceEmailFindings(repositoryRoot) {
  return sourceRoots(repositoryRoot)
    .flatMap(root => listProductionSourceFiles(root))
    .flatMap(file => {
      const content = readFileSync(file, 'utf8');
      return Array.from(content.matchAll(EMAIL_REGEX))
        .map(match => match[0])
        .filter(email => !isAllowedEmail(email))
        .map(email => `${relative(repositoryRoot, file)}: ${email}`);
    });
}

// The shared support and security values as exported by the shared module. The
// node test has no workspace install, so it reads the two literal definitions
// directly and fails if either is no longer a literal.
export function readSharedSupportEmails(repositoryRoot) {
  const source = readFileSync(join(repositoryRoot, SHARED_EMAIL_DEFINITION), 'utf8');
  const values = {};
  for (const match of source.matchAll(
    /export const (SUPPORT_EMAIL|SECURITY_EMAIL)\s*=\s*['"]([^'"]+)['"]/g
  )) {
    values[match[1]] = match[2];
  }
  if (!values.SUPPORT_EMAIL || !values.SECURITY_EMAIL) {
    throw new Error(`${SHARED_EMAIL_DEFINITION} must export SUPPORT_EMAIL and SECURITY_EMAIL`);
  }
  return [values.SUPPORT_EMAIL, values.SECURITY_EMAIL];
}

export function sharedEmailDefinitionFindings(repositoryRoot, sharedEmails) {
  const extensions = new Set([...SOURCE_EXTENSIONS, '.html', '.json']);
  const definition = join(repositoryRoot, SHARED_EMAIL_DEFINITION);
  const supportRoots = [
    ...sourceRoots(repositoryRoot),
    join(repositoryRoot, 'apps/mobile/src'),
    join(repositoryRoot, 'packages/app-shared/src'),
  ];
  const targets = new Set([...sharedEmails].map(email => email.toLowerCase()));
  return supportRoots
    .flatMap(root => listProductionSourceFiles(root, extensions))
    .filter(file => file !== definition)
    .flatMap(file => {
      const emails = Array.from(readFileSync(file, 'utf8').matchAll(EMAIL_REGEX));
      return emails
        .filter(match => targets.has(match[0].toLowerCase()))
        .map(match => `${relative(repositoryRoot, file)}: ${match[0]}`);
    });
}

export function mailgunProviderFiles(repositoryRoot) {
  return sourceRoots(repositoryRoot)
    .flatMap(listNonTestSourceFiles)
    .filter(file => {
      const content = readFileSync(file, 'utf8');
      return MAILGUN_ACCESS_PATTERNS.some(pattern => pattern.test(content));
    })
    .map(file => relative(repositoryRoot, file));
}

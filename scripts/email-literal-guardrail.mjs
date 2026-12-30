// Shared scanner for the email literal guardrail. Zero dependencies so it runs
// both in the no-install `repo-guards` CI job (scripts/email-literal-guardrail.test.mjs)
// and in the web Jest suite (apps/web/src/lib/email-literal-guardrail.test.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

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
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'dist', '.next']);
const MAILGUN_ACCESS_PATTERNS = [
  /from ['"]mailgun\.js['"]/,
  /api\.mailgun\.net/,
  /messages\.create\s*\(/,
];
const SHARED_EMAIL_DEFINITION = 'packages/app-shared/src/support.ts';

const fileCache = new Map();
const contentCache = new Map();

function sourceFiles(dir) {
  let files = fileCache.get(dir);
  if (files) return files;
  files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        files.push(...sourceFiles(join(dir, entry.name)));
      }
      continue;
    }
    if (entry.isFile()) files.push(join(dir, entry.name));
  }
  fileCache.set(dir, files);
  return files;
}

function readSource(file) {
  let content = contentCache.get(file);
  if (content === undefined) {
    content = readFileSync(file, 'utf8');
    contentCache.set(file, content);
  }
  return content;
}

function listProductionSourceFiles(dir, extensions = SOURCE_EXTENSIONS) {
  return sourceFiles(dir).filter(file => {
    if (!extensions.has(extname(file))) return false;
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) return false;
    return !relative(dir, file)
      .split(sep)
      .some(part => EXCLUDED_PATH_PARTS.has(part));
  });
}

function listNonTestSourceFiles(dir) {
  return sourceFiles(dir).filter(file => {
    if (!SOURCE_EXTENSIONS.has(extname(file))) return false;
    return !file.endsWith('.test.ts') && !file.endsWith('.test.tsx');
  });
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
      const content = readSource(file);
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
  const source = readSource(join(repositoryRoot, SHARED_EMAIL_DEFINITION));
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
      const emails = Array.from(readSource(file).matchAll(EMAIL_REGEX));
      return emails
        .filter(match => targets.has(match[0].toLowerCase()))
        .map(match => `${relative(repositoryRoot, file)}: ${match[0]}`);
    });
}

export function mailgunProviderFiles(repositoryRoot) {
  return sourceRoots(repositoryRoot)
    .flatMap(listNonTestSourceFiles)
    .filter(file => {
      const content = readSource(file);
      return MAILGUN_ACCESS_PATTERNS.some(pattern => pattern.test(content));
    })
    .map(file => relative(repositoryRoot, file));
}

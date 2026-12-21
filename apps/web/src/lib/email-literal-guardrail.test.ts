import { readdirSync, readFileSync, statSync } from 'fs';
import { extname, join, relative } from 'path';
import { SECURITY_EMAIL, SUPPORT_EMAIL } from '@kilocode/app-shared/support';

const REPOSITORY_ROOT = join(process.cwd(), '../..');
const SOURCE_ROOTS = [join(process.cwd(), 'src'), join(REPOSITORY_ROOT, 'packages/web-shared/src')];
const SUPPORT_SOURCE_ROOTS = [
  ...SOURCE_ROOTS,
  join(REPOSITORY_ROOT, 'apps/mobile/src'),
  join(REPOSITORY_ROOT, 'packages/app-shared/src'),
];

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

function listProductionSourceFiles(dir: string, extensions = SOURCE_EXTENSIONS): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];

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

function listNonTestSourceFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];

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

function isAllowedEmail(email: string): boolean {
  const normalized = email.toLowerCase();
  if (ALLOWED_EMAILS.has(normalized)) return true;
  if (NON_DELIVERABLE_DOMAINS.some(domain => normalized.endsWith(domain))) return true;
  return PLACEHOLDER_DOMAINS.some(
    domain => normalized.endsWith(`@${domain}`) || normalized.endsWith(`.${domain}`)
  );
}

describe('email literal guardrail', () => {
  it('keeps production source email literals limited to placeholders and approved aliases', () => {
    const findings = SOURCE_ROOTS.flatMap(root => listProductionSourceFiles(root)).flatMap(file => {
      const content = readFileSync(file, 'utf8');
      return Array.from(content.matchAll(EMAIL_REGEX))
        .map(match => match[0])
        .filter(email => !isAllowedEmail(email))
        .map(email => `${relative(REPOSITORY_ROOT, file)}: ${email}`);
    });

    expect(findings).toEqual([]);
  });

  it('defines shared support and security emails only in the shared support module', () => {
    const extensions = new Set([...SOURCE_EXTENSIONS, '.html', '.json']);
    const definition = join(REPOSITORY_ROOT, 'packages/app-shared/src/support.ts');
    const sharedEmails = new Set([SUPPORT_EMAIL, SECURITY_EMAIL].map(email => email.toLowerCase()));
    const findings = SUPPORT_SOURCE_ROOTS.flatMap(root =>
      listProductionSourceFiles(root, extensions)
    )
      .filter(file => file !== definition)
      .flatMap(file => {
        const emails = Array.from(readFileSync(file, 'utf8').matchAll(EMAIL_REGEX));
        return emails
          .filter(match => sharedEmails.has(match[0].toLowerCase()))
          .map(match => `${relative(REPOSITORY_ROOT, file)}: ${match[0]}`);
      });

    expect(findings).toEqual([]);
  });

  it('keeps Mailgun provider access behind the environment-aware transport', () => {
    const providerFiles = SOURCE_ROOTS.flatMap(listNonTestSourceFiles)
      .filter(file => {
        const content = readFileSync(file, 'utf8');
        return MAILGUN_ACCESS_PATTERNS.some(pattern => pattern.test(content));
      })
      .map(file => relative(REPOSITORY_ROOT, file));

    expect(providerFiles).toEqual(['packages/web-shared/src/lib/email-mailgun.ts']);
  });
});

/// <reference types="node" />
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

const SRC_DIR = dirname(fileURLToPath(import.meta.url));

const i18nextSpy = vi.hoisted(() => ({
  createInstance: vi.fn(() => ({ init: vi.fn(), t: vi.fn() })),
}));

vi.mock('i18next', () => ({
  default: { createInstance: i18nextSpy.createInstance },
}));

function parseStaticImports(source: string): string[] {
  const specifiers: string[] = [];
  const fromPattern = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([^;]*?)\bfrom\s+['"]([^'"]+)['"]/g;
  const sideEffectPattern = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;

  for (const match of source.matchAll(fromPattern)) {
    if (!match[1]) specifiers.push(match[3]!);
  }
  for (const match of source.matchAll(sideEffectPattern)) {
    specifiers.push(match[1]!);
  }
  return specifiers;
}

function resolveLocalImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function collectReachableModules(entry: string): Set<string> {
  const reached = new Set<string>();
  const bare = new Set<string>();
  const pending = [entry];

  while (pending.length > 0) {
    const file = pending.pop()!;
    if (reached.has(file)) continue;
    reached.add(file);

    for (const specifier of parseStaticImports(readFileSync(file, 'utf8'))) {
      const local = resolveLocalImport(file, specifier);
      if (local === null) {
        bare.add(specifier);
      } else if (local.endsWith('.ts') || local.endsWith('.tsx')) {
        pending.push(local);
      } else {
        reached.add(local);
      }
    }
  }

  return new Set([...reached, ...bare]);
}

describe('@kilocode/notifications root entry', () => {
  it('does not reach locale catalogs, i18next, or locale-backed modules', () => {
    const graph = collectReachableModules(join(SRC_DIR, 'index.ts'));
    const forbidden = [...graph].filter(
      file =>
        file === 'i18next' ||
        /\/locales\/[^/]+\.json$/.test(file) ||
        /\/(i18n|i18n-entry|push-copy|push-params)\.ts$/.test(file)
    );

    expect(forbidden).toEqual([]);
  });

  it('loads the root entry without initializing i18next', async () => {
    const root = await import('./index');

    expect(i18nextSpy.createInstance).not.toHaveBeenCalled();
    expect(root.badgeBucketForConversation('sandbox', 'conversation')).toBe(
      'kiloclaw:sandbox:conversation'
    );
  });

  it('keeps locale-backed helpers on the i18n subpath', async () => {
    const entry = await import('./i18n-entry');
    const names = [
      'resolvePushLocale',
      'translatePush',
      'genericPushTitle',
      'genericPushContentForPushData',
      'accountSecurityPushCopy',
      'SECURITY_FINDING_SEVERITY_KEYS',
      'securityFindingSeverityLabel',
      'localizedPushParams',
    ];

    for (const name of names) {
      expect(entry).toHaveProperty(name);
    }
  });

  it('publishes the i18n subpath export', () => {
    const manifest = JSON.parse(readFileSync(join(SRC_DIR, '..', 'package.json'), 'utf8')) as {
      exports?: Record<string, string>;
    };

    expect(manifest.exports?.['.']).toBe('./src/index.ts');
    expect(manifest.exports?.['./schemas']).toBe('./src/schemas.ts');
    expect(manifest.exports?.['./i18n']).toBe('./src/i18n-entry.ts');
  });

  it('re-exports the shared notification-preference contract', async () => {
    const root = await import('./index');

    expect([...root.NOTIFICATION_PREFERENCE_CATEGORY_KEYS]).toEqual([
      'chatMessages',
      'agentAttention',
      'agentUpdates',
      'sessionStatus',
      'kiloclawActivity',
      'balanceAlerts',
      'spendAlerts',
      'securityFindings',
    ]);
    expect([...root.NOTIFICATION_PREVIEW_MODES]).toEqual(['generic', 'full']);
    expect(root.DEFAULT_NOTIFICATION_PREVIEW_MODE).toBe('generic');
    expect(root.notificationPreviewModeSchema.safeParse('generic').success).toBe(true);
    expect(root.notificationPreviewModeSchema.safeParse('full').success).toBe(true);
    expect(root.notificationPreviewModeSchema.safeParse('other').success).toBe(false);
  });
});

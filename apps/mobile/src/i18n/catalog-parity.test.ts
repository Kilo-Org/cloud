import { describe, expect, it, vi } from 'vitest';

import { CATALOG_LOADERS } from './catalogs';
import { SUPPORTED_LANGUAGES } from './languages';

/**
 * A translated catalog carries exactly the keys English defines. The launcher
 * copy once moved from `launcher.newAgent` to `glanceable.newAgent`, and the
 * orphan key stayed behind in all 86 catalogs until `check:i18n` reported it.
 * This test pins that class to a fast unit check, so a key removed from
 * `en.json` cannot quietly linger in every other catalog and slip past review.
 *
 * Keys that differ only by a plural category (`_one`, `_few`, ...) collapse to
 * their family: a language needs its own categories, and English is not the
 * reference for those. The family itself must match, exactly as
 * `tools/i18n/check-catalogs.mjs` enforces.
 */
const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/;

/**
 * Keys `en.json` defines that the translation slice still has to land in every
 * catalog. English copy is written first, and only the translation slice may
 * write another catalog (apps/mobile/AGENTS.md; every other slice's catalog
 * edit is reverted), so copy a slice adds sits in `en.json` alone until that
 * slice runs. Only these keys may be absent; `pnpm check:i18n` still fails
 * every one of them, as does the section's `i18n-missing.py` gate, so the gap
 * cannot ship. Delete an entry the translation slice has landed in every
 * catalog.
 *
 * Lands in every catalog, so the missing-key assertion stays strict for them:
 * the `notifications.category.*Unavailable` reasons, the Agents tab
 * header link (`agents.sessionList.pastSessions`), the scheduled-session labels
 * the count lines, the session list and the glanceable surfaces show
 * (`common.scheduled`, `agents.sessionRow.scheduledBadge`, `glanceable.scheduledWakes`),
 * the `prReview.discussion.*` / `prReview.announce.*` comment-CRUD keys (the
 * mobile comment edit/delete copy), the profile-editor validation copy (the
 * duplicate-key refusal and the MCP bound messages), the session-preview copy,
 * and the `/` suggestion list's skill-row keys
 * (`agentChat.slashCommands.skillBadge` and
 * `agentChat.slashCommands.useSkillCommand`, added by
 * `slash-command-suggestions.tsx`), the `credits.*` keys of the Buy credits
 * screen, and the new-session footer's reasons that hold Start
 * (`agentChat.newSession.profileLoadingToStart`,
 * `agentChat.newSession.attachmentUploadingToStart`,
 * `agentChat.newSession.modelMissingToStart`,
 * `agentChat.newSession.staleRepositoryToStart`, so a disabled Start is never
 * silent) have all landed in every catalog, so the missing-key assertion is
 * strict again and nothing is pending.
 */
const PENDING_TRANSLATION_KEYS = new Set<string>();

function keyFamilies(value: unknown, prefix = '', out = new Set<string>()): Set<string> {
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      keyFamilies(child, path, out);
    } else {
      out.add(path.replace(PLURAL_SUFFIX, ''));
    }
  }
  return out;
}

const ENGLISH_FAMILIES = keyFamilies(CATALOG_LOADERS.en());

describe('catalog keys', () => {
  it('names only pending keys en.json defines', () => {
    for (const key of PENDING_TRANSLATION_KEYS) {
      expect(ENGLISH_FAMILIES.has(key), `${key} is not an English key family`).toBe(true);
    }
  });

  it.each(SUPPORTED_LANGUAGES.filter(tag => tag !== 'en'))(
    '%s defines exactly the English key families',
    tag => {
      const families = keyFamilies(CATALOG_LOADERS[tag]());
      expect(
        [...families].filter(key => !ENGLISH_FAMILIES.has(key)),
        `${tag} defines keys en.json does not`
      ).toEqual([]);
      expect(
        [...ENGLISH_FAMILIES].filter(
          key => !families.has(key) && !PENDING_TRANSLATION_KEYS.has(key)
        ),
        `${tag} is missing keys en.json defines`
      ).toEqual([]);
    }
  );

  it('ignores a global require installed by another module', async () => {
    const globalWithRequire = globalThis as { require?: unknown };
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'require');
    globalWithRequire.require = () => ({ common: { cancel: 'Wrong catalog' } });

    try {
      vi.resetModules();
      const loaded = await import('./catalogs');

      expect(loaded.CATALOG_LOADERS.es()).toEqual(CATALOG_LOADERS.es());
    } finally {
      if (previous) {
        Object.defineProperty(globalThis, 'require', previous);
      } else {
        delete globalWithRequire.require;
      }
      vi.resetModules();
    }
  });
});

/**
 * Type contract for the orphaned-findings card. The verdict on the row shape
 * comes from `pnpm typecheck` (tsgo --noEmit): the card's prop MUST stay derived
 * from the orphaned-repositories query result so it cannot drift from the
 * server payload. Structural types erase inline aliases, so the source guard
 * below proves the derivation itself at runtime too.
 */
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { dirname, join } from 'node:path';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { type ComponentProps } from 'react';
import { describe, expect, it } from 'vitest';

import { type OrphanedRepository } from '@/lib/hooks/use-security-orphaned-findings';

import { type OrphanedFindingsCard } from './orphaned-findings-card';

type OrphanedRepositoriesProp = ComponentProps<typeof OrphanedFindingsCard>['orphanedRepositories'];

const HERE = dirname(fileURLToPath(import.meta.url));

/** Keeps a comment that mentions the shape from satisfying or failing the guard. */
function stripComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, match => match.replaceAll(/[^\n]/g, ''))
    .replaceAll(/\/\/[^\n]*/g, '');
}

const CARD_SOURCE = stripComments(readFileSync(join(HERE, 'orphaned-findings-card.tsx'), 'utf8'));
const HOOK_SOURCE = stripComments(
  readFileSync(join(HERE, '../../lib/hooks/use-security-orphaned-findings.ts'), 'utf8')
);

describe('orphaned findings card types', () => {
  it('derives the card prop from the orphaned-repositories query result', () => {
    expect(CARD_SOURCE).toMatch(
      /import\s*\{[^}]*type OrphanedRepository[^}]*\}\s*from\s*['"]@\/lib\/hooks\/use-security-orphaned-findings['"]/
    );
    expect(CARD_SOURCE).toMatch(
      /orphanedRepositories:\s*readonly OrphanedRepository\[\]\s*\|\s*undefined\s*;/
    );
    expect(CARD_SOURCE).not.toContain('findingCount: number');

    expect(HOOK_SOURCE).toMatch(
      /export type OrphanedRepository\s*=\s*NonNullable<\s*ReturnType<typeof useOrphanedRepositories>\['data'\]\s*>\[number\]/
    );
    expect(HOOK_SOURCE).not.toContain('findingCount: number');
  });

  it('accepts the rows the orphaned-repositories query returns', () => {
    const repositories: readonly OrphanedRepository[] = [
      { repoFullName: 'acme/orphan', findingCount: 2 },
    ];
    const prop: OrphanedRepositoriesProp = repositories;
    void prop;
  });

  it('rejects a row whose finding count drifts from the query shape', () => {
    const drifted: OrphanedRepositoriesProp = [
      // @ts-expect-error findingCount is a number in the query result
      { repoFullName: 'acme/orphan', findingCount: '2' },
    ];
    void drifted;
  });
});

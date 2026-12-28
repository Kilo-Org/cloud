import { type RepositoryModelOverrideInput } from '@kilocode/app-shared/code-review';
import { describe, expect, it, vi } from 'vitest';

import { type ConfigPatch } from '@/lib/code-reviewer-config';
import {
  addableRepositoryOptions,
  buildRepositoryModelOverrideItems,
  type OverridableRepository,
  repositoryModelOverrideHandlers,
} from './code-reviewer-repo-models';

const REPOSITORIES: OverridableRepository[] = [
  { id: 1, fullName: 'acme/api' },
  { id: '2', fullName: 'acme/web' },
  { id: 3, fullName: 'acme/docs' },
];

const OPTIONS = {
  repositories: REPOSITORIES,
  repositoriesLoaded: true,
  reviewAllRepositories: false,
  selectedRepositoryIds: [1],
};

describe('buildRepositoryModelOverrideItems', () => {
  it('keeps saved overrides outside the selection and reports their scope', () => {
    const overrides: RepositoryModelOverrideInput[] = [
      { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'model-a' },
      { repositoryId: '2', repoFullName: 'acme/web', modelSlug: 'model-b' },
    ];

    const items = buildRepositoryModelOverrideItems({ ...OPTIONS, overrides });

    expect(items).toEqual([
      {
        repositoryId: 1,
        repoFullName: 'acme/api',
        availability: 'available',
        inScope: true,
        override: overrides[0],
      },
      {
        repositoryId: '2',
        repoFullName: 'acme/web',
        availability: 'available',
        inScope: false,
        override: overrides[1],
      },
    ]);
  });

  it('treats every saved override as in scope in all-repositories mode', () => {
    const items = buildRepositoryModelOverrideItems({
      ...OPTIONS,
      reviewAllRepositories: true,
      selectedRepositoryIds: [],
      overrides: [{ repositoryId: 3, repoFullName: 'acme/docs', modelSlug: 'model-c' }],
    });

    expect(items[0]?.inScope).toBe(true);
  });

  it('uses the provider current name and availability states', () => {
    const items = buildRepositoryModelOverrideItems({
      ...OPTIONS,
      repositories: [{ id: 1, fullName: 'acme/renamed-api' }],
      overrides: [
        { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'model-a' },
        { repositoryId: 3, repoFullName: 'acme/docs', modelSlug: 'model-c' },
      ],
    });

    expect(items[0]).toMatchObject({
      repoFullName: 'acme/renamed-api',
      availability: 'available',
    });
    expect(items[1]).toMatchObject({
      repoFullName: 'acme/docs',
      availability: 'unavailable',
    });

    const unknown = buildRepositoryModelOverrideItems({
      ...OPTIONS,
      repositoriesLoaded: false,
      repositories: [],
      overrides: [{ repositoryId: 3, repoFullName: 'acme/docs', modelSlug: 'model-c' }],
    });
    expect(unknown[0]?.availability).toBe('unknown');
  });

  it('unions saved overrides with session drafts without duplicating an id', () => {
    const items = buildRepositoryModelOverrideItems({
      ...OPTIONS,
      overrides: [{ repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'model-a' }],
      drafts: [
        { id: 1, fullName: 'acme/api' },
        { id: 3, fullName: 'acme/docs' },
      ],
    });

    expect(items.map(item => item.repositoryId)).toEqual([1, 3]);
    expect(items[0]?.override?.modelSlug).toBe('model-a');
    expect(items[1]?.override).toBeNull();
    expect(items[1]?.inScope).toBe(false);
  });

  it('keeps the first duplicate saved override', () => {
    const first: RepositoryModelOverrideInput = {
      repositoryId: 1,
      repoFullName: 'acme/api',
      modelSlug: 'first',
    };
    const second: RepositoryModelOverrideInput = {
      repositoryId: 1,
      repoFullName: 'acme/api',
      modelSlug: 'second',
    };

    const items = buildRepositoryModelOverrideItems({
      ...OPTIONS,
      overrides: [first, second],
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.override).toBe(first);
  });

  it('keeps numeric and string ids distinct', () => {
    const items = buildRepositoryModelOverrideItems({
      ...OPTIONS,
      repositories: [
        { id: 1, fullName: 'acme/numeric-one' },
        { id: '1', fullName: 'acme/string-one' },
      ],
      selectedRepositoryIds: [1],
      overrides: [{ repositoryId: 1, repoFullName: 'acme/numeric-one', modelSlug: 'model-a' }],
      drafts: [{ id: '1', fullName: 'acme/string-one' }],
    });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      repositoryId: 1,
      repoFullName: 'acme/numeric-one',
      availability: 'available',
      inScope: true,
    });
    expect(items[1]).toMatchObject({
      repositoryId: '1',
      repoFullName: 'acme/string-one',
      availability: 'available',
      inScope: false,
      override: null,
    });
  });

  it('reads each override id once and scales linearly', () => {
    const size = 200;
    let idReads = 0;
    const overrides: RepositoryModelOverrideInput[] = Array.from({ length: size }, (_, index) => ({
      get repositoryId() {
        idReads += 1;
        return index;
      },
      repoFullName: `acme/repo-${index}`,
      modelSlug: `model-${index}`,
    }));

    const items = buildRepositoryModelOverrideItems({ ...OPTIONS, overrides });

    expect(items).toHaveLength(size);
    expect(idReads).toBe(size);
  });
});

describe('addableRepositoryOptions', () => {
  it('excludes already listed ids with typed identity', () => {
    expect(addableRepositoryOptions(REPOSITORIES, [1, '2'])).toEqual([
      { id: 3, fullName: 'acme/docs' },
    ]);
    expect(addableRepositoryOptions(REPOSITORIES, ['1'])).toEqual(REPOSITORIES);
  });
});

describe('repositoryModelOverrideHandlers', () => {
  it('sets one override and preserves every other saved entry without touching scope', () => {
    const save = vi.fn<(patch: ConfigPatch) => void>();
    const overrides: RepositoryModelOverrideInput[] = [
      { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'model-a' },
      { repositoryId: '2', repoFullName: 'acme/web', modelSlug: 'model-b' },
    ];
    const { set } = repositoryModelOverrideHandlers(overrides, save);

    set({
      repositoryId: 1,
      repoFullName: 'acme/api',
      modelSlug: 'model-new',
      thinkingEffort: 'high',
    });

    expect(save).toHaveBeenCalledTimes(1);
    const patch = save.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(patch).toEqual({
      repositoryModelOverrides: [
        overrides[1],
        {
          repositoryId: 1,
          repoFullName: 'acme/api',
          modelSlug: 'model-new',
          thinkingEffort: 'high',
        },
      ],
    });
    expect(patch).not.toHaveProperty('repositorySelectionMode');
    expect(patch).not.toHaveProperty('selectedRepositoryIds');
  });

  it('removes one override with strict identity and keeps other entries', () => {
    const save = vi.fn<(patch: ConfigPatch) => void>();
    const overrides: RepositoryModelOverrideInput[] = [
      { repositoryId: 1, repoFullName: 'acme/api', modelSlug: 'model-a' },
      { repositoryId: '1', repoFullName: 'acme/string-one', modelSlug: 'model-b' },
    ];
    const { remove } = repositoryModelOverrideHandlers(overrides, save);

    remove(1);

    expect(save).toHaveBeenCalledWith({ repositoryModelOverrides: [overrides[1]] });
  });
});

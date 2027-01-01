import type { KFactoryDocumentSummary } from './documents';
import {
  findKFactoryDocumentForTarget,
  resolveKFactoryDocumentTargets,
  toKFactoryDocumentLinkTarget,
} from './document-links';

function documentSummary(
  overrides: Partial<KFactoryDocumentSummary> & Pick<KFactoryDocumentSummary, 'id' | 'name'>
): KFactoryDocumentSummary {
  return {
    taskId: 'task-1',
    scope: 'task',
    unitId: null,
    version: 1,
    retiredAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    currentRevision: {
      id: `${overrides.id}-revision`,
      version: 1,
      mediaType: 'text/markdown',
      role: null,
      createdBy: 'owner',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

describe('KFactory document links', () => {
  it('preserves unit scope for relative links from unit documents', () => {
    const source = { scope: 'unit' as const, unitId: 'u1', name: 'guide.md' };
    const [target] = resolveKFactoryDocumentTargets('[other](other.md)', source, []);
    expect(target).toMatchObject({
      scope: 'unit',
      unitId: 'u1',
      name: 'other.md',
    });

    const targetDocument = documentSummary({
      id: 'unit-doc',
      name: 'other.md',
      scope: 'unit',
      unitId: 'u1',
      currentRevision: {
        id: 'unit-doc-revision',
        version: 1,
        mediaType: 'text/markdown',
        role: null,
        createdBy: 'owner',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    });
    expect(toKFactoryDocumentLinkTarget(targetDocument)).toMatchObject({
      documentId: 'unit-doc',
      revisionId: 'unit-doc-revision',
      milestoneId: null,
      unitId: 'u1',
    });
  });

  it('prefers task-scope paths over milestone prefixes for task-scope sources', () => {
    const source = { scope: 'task' as const, name: 'M1/index.md' };
    const [target] = resolveKFactoryDocumentTargets('[notes](notes.md)', source, [{ id: 'M1' }]);
    expect(target).toMatchObject({
      scope: 'milestone',
      milestoneId: 'M1',
      name: 'notes.md',
      taskScopeName: 'M1/notes.md',
    });

    const taskDocument = documentSummary({ id: 'task-doc', name: 'M1/notes.md', scope: 'task' });
    const milestoneDocument = documentSummary({
      id: 'milestone-doc',
      name: 'notes.md',
      scope: 'milestone',
      milestoneId: 'M1',
    });
    expect(findKFactoryDocumentForTarget([taskDocument, milestoneDocument], target)?.id).toBe(
      'task-doc'
    );
    expect(findKFactoryDocumentForTarget([milestoneDocument], target)?.id).toBe('milestone-doc');
  });
});

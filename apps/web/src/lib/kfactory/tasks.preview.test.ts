import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import {
  configurationRevisions,
  configurations,
  contentVersions,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from './schema';
import {
  KFACTORY_BUILTIN_MACHINE_VERSION,
  KFACTORY_WORK_ITEM_STATE_CONDITION,
  previewKFactoryTask,
  type KFactoryTaskSnapshot,
  type UpdateKFactoryTaskInput,
} from './tasks';

type ContentEntry = {
  objectKey: string;
  text: string;
  ownerId: string;
  state: 'pending' | 'ready' | 'abandoned';
};

type Harness = {
  ownerId: string;
  taskId: string;
  revisionId: string;
  configurationId: string;
  configurationRevisionId: string;
  snapshot: KFactoryTaskSnapshot;
  content: Map<string, ContentEntry>;
  snapshotLog: string[];
  contentQueryIds: string[][];
};

let nextSyntheticId = 1;

function syntheticId(): string {
  const value = nextSyntheticId;
  nextSyntheticId += 1;
  return `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
}

function addContent(harness: Harness, text: string): string {
  const id = syntheticId();
  harness.content.set(id, {
    objectKey: `content/${id}`,
    text,
    ownerId: harness.ownerId,
    state: 'ready',
  });
  return id;
}

function createHarness(options?: {
  unitCount?: number;
  checklistPerUnit?: number;
  promptText?: string;
  milestones?: Array<{
    id: string;
    planText: string | null;
    exitText: string | null;
    outline: boolean;
  }>;
}): Harness {
  const harness: Harness = {
    ownerId: 'owner-preview',
    taskId: syntheticId(),
    revisionId: syntheticId(),
    configurationId: syntheticId(),
    configurationRevisionId: syntheticId(),
    snapshot: undefined as unknown as KFactoryTaskSnapshot,
    content: new Map(),
    snapshotLog: [],
    contentQueryIds: [],
  };

  const promptContentId = addContent(harness, options?.promptText ?? 'Original prompt.');
  const milestoneDefinitions = options?.milestones ?? [
    {
      id: 'M1',
      planText: 'Original plan.',
      exitText: 'Original exit criteria.',
      outline: false,
    },
  ];
  const milestones = milestoneDefinitions.map((milestone, position) => ({
    id: milestone.id,
    position,
    planContentId: milestone.planText === null ? null : addContent(harness, milestone.planText),
    exitCriteriaContentId:
      milestone.exitText === null ? null : addContent(harness, milestone.exitText),
    outline: milestone.outline,
  }));

  const unitCount = options?.unitCount ?? 3;
  const checklistPerUnit = options?.checklistPerUnit ?? 2;
  const units = Array.from({ length: unitCount }, (_, index) => {
    const id = `U${index + 1}`;
    return {
      id,
      position: index,
      milestoneId: milestones[0]?.id ?? null,
      descriptionContentId: addContent(harness, `Unit ${id} description.`),
      machineVersion: KFACTORY_BUILTIN_MACHINE_VERSION,
      state: 'pending',
      version: 1,
      conditions:
        index === 0
          ? []
          : [
              {
                position: 0,
                condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
                prerequisiteUnitId: 'U1',
                prerequisiteState: 'done',
              },
            ],
      checklist: Array.from({ length: checklistPerUnit }, (_, itemIndex) => ({
        id: `${id}-C${itemIndex + 1}`,
        position: itemIndex,
        labelContentId: addContent(harness, `Unit ${id} checklist ${itemIndex + 1}.`),
        done: false,
        completedBy: null,
        completedAt: null,
      })),
    };
  });

  harness.snapshot = {
    revisionId: harness.revisionId,
    taskId: harness.taskId,
    version: 1,
    promptContentId,
    configurationId: harness.configurationId,
    configurationRevisionId: harness.configurationRevisionId,
    machineVersion: KFACTORY_BUILTIN_MACHINE_VERSION,
    taskState: 'open',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    milestones,
    units,
  };

  return harness;
}

function extractWhereStrings(condition: unknown): string[] {
  const values: string[] = [];
  const seen = new Set<object>();
  const visit = (node: unknown) => {
    if (typeof node === 'string') {
      values.push(node);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = node as Record<string, unknown>;
    if ('queryChunks' in record) visit(record.queryChunks);
    if ('value' in record) visit(record.value);
  };
  visit(condition);
  return values;
}

function createFakeDb(harness: Harness): Pick<KFactoryDatabase, 'select'> {
  const snapshotLabels = new Map<unknown, string>([
    [taskRevisionMilestones, 'milestones'],
    [taskRevisionUnits, 'units'],
    [taskRevisionUnitConditions, 'conditions'],
    [taskRevisionUnitChecklist, 'checklist'],
  ]);

  const resolveRows = (table: unknown, where: unknown) => {
    const params = extractWhereStrings(where);
    const includes = (value: string) => params.includes(value);
    const snapshot = harness.snapshot;

    if (table === tasks) {
      if (!includes(harness.taskId) || !includes(harness.ownerId)) return [];
      return [
        {
          id: harness.taskId,
          version: snapshot.version,
          currentRevisionId: harness.revisionId,
          createdAt: snapshot.createdAt,
          updatedAt: snapshot.createdAt,
        },
      ];
    }
    if (table === taskRevisions) {
      if (!includes(harness.ownerId) || !includes(harness.taskId)) return [];
      return [
        {
          id: harness.revisionId,
          taskId: harness.taskId,
          version: snapshot.version,
          promptContentId: snapshot.promptContentId,
          configurationId: snapshot.configurationId,
          configurationRevisionId: snapshot.configurationRevisionId,
          machineVersion: snapshot.machineVersion,
          taskState: snapshot.taskState,
          createdAt: snapshot.createdAt,
        },
      ];
    }
    if (table === taskRevisionMilestones) {
      return snapshot.milestones.map(milestone => ({ ...milestone }));
    }
    if (table === taskRevisionUnits) {
      return snapshot.units.map(unit => ({
        id: unit.id,
        position: unit.position,
        milestoneId: unit.milestoneId,
        descriptionContentId: unit.descriptionContentId,
        machineVersion: unit.machineVersion,
        state: unit.state,
        version: unit.version,
      }));
    }
    if (table === taskRevisionUnitConditions) {
      return snapshot.units.flatMap(unit =>
        unit.conditions.map(condition => ({
          unitId: unit.id,
          position: condition.position,
          condition: condition.condition,
          prerequisiteUnitId: condition.prerequisiteUnitId,
          prerequisiteState: condition.prerequisiteState,
        }))
      );
    }
    if (table === taskRevisionUnitChecklist) {
      return snapshot.units.flatMap(unit =>
        unit.checklist.map(item => ({
          unitId: unit.id,
          id: item.id,
          position: item.position,
          labelContentId: item.labelContentId,
          done: item.done,
          completedBy: item.completedBy,
          completedAt: item.completedAt,
        }))
      );
    }
    if (table === configurations || table === configurationRevisions) {
      if (!includes(harness.ownerId) || !includes(harness.configurationId)) return [];
      return [{ id: harness.configurationId, workflow: null }];
    }
    if (table === contentVersions) {
      const requestedIds = [...new Set(params.filter(value => harness.content.has(value)))].sort();
      harness.contentQueryIds.push(requestedIds);
      return requestedIds.flatMap(id => {
        const entry = harness.content.get(id);
        if (!entry) return [];
        if (entry.state !== 'ready') return [];
        if (!includes(entry.ownerId) || !includes(entry.state)) return [];
        return [{ id, objectKey: entry.objectKey }];
      });
    }
    throw new Error('Unexpected table in preview test');
  };

  const select = () => {
    let table: unknown;
    let where: unknown;
    const builder = {
      from(nextTable: unknown) {
        table = nextTable;
        return builder;
      },
      innerJoin() {
        return builder;
      },
      where(condition: unknown) {
        where = condition;
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        const rowsPromise = Promise.resolve().then(async () => {
          const label = snapshotLabels.get(table);
          if (label) {
            harness.snapshotLog.push(`start:${label}`);
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          const rows = resolveRows(table, where);
          if (label) harness.snapshotLog.push(`resolve:${label}`);
          return rows;
        });
        return rowsPromise.then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return { select } as unknown as Pick<KFactoryDatabase, 'select'>;
}

function createStore(harness: Harness) {
  const reads: string[] = [];
  const store: KFactoryBlobStore = {
    put: async () => {
      throw new Error('Preview must not write content');
    },
    get: async key => {
      reads.push(key);
      for (const entry of harness.content.values()) {
        if (entry.objectKey === key) return new Response(entry.text).body;
      }
      return null;
    },
    delete: async () => {
      throw new Error('Preview must not delete content');
    },
  };
  return { store, reads };
}

function preview(harness: Harness, input: UpdateKFactoryTaskInput) {
  const db = createFakeDb(harness);
  const { store, reads } = createStore(harness);
  return {
    reads,
    result: previewKFactoryTask(db as KFactoryDatabase, store, {
      ownerId: harness.ownerId,
      taskId: harness.taskId,
      input,
    }),
  };
}

beforeEach(() => {
  nextSyntheticId = 1;
});

describe('KFactory task preview', () => {
  it('reads only the old prompt and starts snapshot queries together for a prompt-only edit', async () => {
    const harness = createHarness({ unitCount: 20, checklistPerUnit: 2 });
    const { result, reads } = preview(harness, {
      expectedVersion: 1,
      prompt: 'Updated prompt.',
    });

    const response = await result;
    expect(response).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        taskId: harness.taskId,
        currentVersion: 1,
        proposedVersion: 2,
        changed: true,
        changes: [{ kind: 'prompt', action: 'updated' }],
      }),
    });
    expect(reads).toEqual([`content/${harness.snapshot.promptContentId}`]);
    expect(harness.contentQueryIds).toEqual([[harness.snapshot.promptContentId]]);
    expect(harness.snapshotLog.slice(0, 4).every(entry => entry.startsWith('start:'))).toBe(true);
    expect(harness.snapshotLog.slice(0, 4).map(entry => entry.slice('start:'.length))).toEqual(
      expect.arrayContaining(['milestones', 'units', 'conditions', 'checklist'])
    );
    expect(harness.snapshotLog).toHaveLength(8);
  });

  it('compares supplied replacements for equality and reports unchanged text', async () => {
    const harness = createHarness({ unitCount: 1, checklistPerUnit: 1 });
    const { result, reads } = preview(harness, {
      expectedVersion: 1,
      prompt: 'Original prompt.',
      milestones: [
        {
          id: 'M1',
          plan: 'Original plan.',
          exitCriteria: 'Original exit criteria.',
          outline: false,
        },
      ],
      units: [
        {
          id: 'U1',
          milestoneId: 'M1',
          description: 'Unit U1 description.',
          checklist: [{ id: 'U1-C1', label: 'Unit U1 checklist 1.' }],
        },
      ],
    });

    expect(await result).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        changed: false,
        changes: [],
      }),
    });
    expect(reads.sort()).toEqual(
      [
        harness.snapshot.promptContentId,
        harness.snapshot.milestones[0]?.planContentId,
        harness.snapshot.milestones[0]?.exitCriteriaContentId,
        harness.snapshot.units[0]?.descriptionContentId,
        harness.snapshot.units[0]?.checklist[0]?.labelContentId,
      ]
        .map(id => `content/${id}`)
        .sort()
    );
  });

  it('reports updated text fields in response order', async () => {
    const harness = createHarness({ unitCount: 1, checklistPerUnit: 1 });
    const { result } = preview(harness, {
      expectedVersion: 1,
      prompt: 'Changed prompt.',
      milestones: [
        {
          id: 'M1',
          plan: 'Changed plan.',
          exitCriteria: 'Original exit criteria.',
          outline: false,
        },
      ],
      units: [
        {
          id: 'U1',
          milestoneId: 'M1',
          description: 'Changed unit description.',
          checklist: [{ id: 'U1-C1', label: 'Changed checklist label.' }],
        },
      ],
    });

    expect(await result).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        changed: true,
        changes: [
          { kind: 'prompt', action: 'updated' },
          { kind: 'milestone', id: 'M1', action: 'updated', fields: ['plan'] },
          { kind: 'unit', id: 'U1', action: 'updated', fields: ['description'] },
          {
            kind: 'checklist',
            unitId: 'U1',
            id: 'U1-C1',
            action: 'updated',
            fields: ['label'],
          },
        ],
      }),
    });
  });

  it('does not read old text for additions, removals, or null transitions', async () => {
    const harness = createHarness({
      unitCount: 1,
      checklistPerUnit: 1,
      milestones: [
        { id: 'M1', planText: 'Old plan.', exitText: null, outline: false },
        { id: 'M2', planText: null, exitText: null, outline: false },
        { id: 'M4', planText: 'Removed plan.', exitText: 'Removed exit.', outline: false },
      ],
    });

    const response = await preview(harness, {
      expectedVersion: 1,
      milestones: [
        { id: 'M1', outline: false },
        { id: 'M2', plan: 'New plan.', outline: false },
        { id: 'M3', plan: 'Added plan.', outline: false },
      ],
      units: [
        {
          id: 'U2',
          milestoneId: 'M3',
          description: 'Added unit.',
          checklist: [{ id: 'U2-C1', label: 'Added checklist.' }],
        },
      ],
    }).result;

    expect(response).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        changed: true,
        changes: [
          { kind: 'milestone', id: 'M1', action: 'updated', fields: ['plan'] },
          { kind: 'milestone', id: 'M2', action: 'updated', fields: ['plan'] },
          { kind: 'milestone', id: 'M3', action: 'added' },
          { kind: 'milestone', id: 'M4', action: 'removed' },
          { kind: 'unit', id: 'U2', action: 'added' },
          { kind: 'checklist', unitId: 'U2', id: 'U2-C1', action: 'added' },
          { kind: 'unit', id: 'U1', action: 'removed' },
          { kind: 'checklist', unitId: 'U1', id: 'U1-C1', action: 'removed' },
        ],
      }),
    });
    expect(harness.contentQueryIds).toEqual([]);
  });

  it('preserves completion attribution and reflects condition graph changes', async () => {
    const harness = createHarness({ unitCount: 2, checklistPerUnit: 1 });
    const completedAt = new Date('2026-02-03T04:05:06.000Z');
    const checklistItem = harness.snapshot.units[0]?.checklist[0];
    if (!checklistItem) throw new Error('Expected checklist item');
    checklistItem.done = true;
    checklistItem.completedBy = 'actor-1';
    checklistItem.completedAt = completedAt;

    const response = await preview(harness, {
      expectedVersion: 1,
      units: [
        {
          id: 'U1',
          milestoneId: 'M1',
          description: 'Unit U1 description.',
          checklist: [{ id: 'U1-C1', label: 'Renamed checklist.', done: true }],
        },
        {
          id: 'U2',
          milestoneId: 'M1',
          description: 'Unit U2 description.',
          conditions: [
            {
              condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
              workItemId: 'U1',
              state: 'pending',
            },
          ],
        },
      ],
    }).result;

    expect(response).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        changed: true,
        changes: [
          {
            kind: 'checklist',
            unitId: 'U1',
            id: 'U1-C1',
            action: 'updated',
            fields: ['label'],
          },
          { kind: 'unit', id: 'U2', action: 'updated', fields: ['conditions'] },
          { kind: 'checklist', unitId: 'U2', id: 'U2-C1', action: 'removed' },
          {
            kind: 'condition',
            unitId: 'U2',
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'U1',
            state: 'pending',
            action: 'added',
          },
          {
            kind: 'condition',
            unitId: 'U2',
            condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
            workItemId: 'U1',
            state: 'done',
            action: 'removed',
          },
        ],
        graph: {
          roots: ['U1'],
          children: { U1: ['U2'], U2: [] },
          prerequisites: { U1: [], U2: ['U1'] },
          joins: [],
          ready: ['U1', 'U2'],
          waiting: {},
        },
      }),
    });
  });

  it('rejects unavailable content that must be read but ignores unread reused content', async () => {
    const missingPrompt = createHarness({ unitCount: 2, checklistPerUnit: 1 });
    const promptEntry = missingPrompt.content.get(missingPrompt.snapshot.promptContentId);
    if (!promptEntry) throw new Error('Expected prompt content');
    promptEntry.state = 'pending';
    await expect(
      preview(missingPrompt, { expectedVersion: 1, prompt: 'Changed prompt.' }).result
    ).rejects.toThrow('KFactory task content is unavailable');

    const otherOwner = createHarness({ unitCount: 2, checklistPerUnit: 1 });
    const otherPrompt = otherOwner.content.get(otherOwner.snapshot.promptContentId);
    if (!otherPrompt) throw new Error('Expected prompt content');
    otherPrompt.ownerId = 'owner-other';
    await expect(
      preview(otherOwner, { expectedVersion: 1, prompt: 'Changed prompt.' }).result
    ).rejects.toThrow('KFactory task content is unavailable');

    const reusedMissing = createHarness({ unitCount: 2, checklistPerUnit: 1 });
    const unitEntry = reusedMissing.content.get(
      reusedMissing.snapshot.units[0]?.descriptionContentId ?? ''
    );
    if (!unitEntry) throw new Error('Expected unit content');
    unitEntry.state = 'pending';
    const response = await preview(reusedMissing, {
      expectedVersion: 1,
      prompt: 'Changed prompt.',
    }).result;
    expect(response).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        changed: true,
        changes: [{ kind: 'prompt', action: 'updated' }],
      }),
    });
  });

  it('deduplicates repeated content IDs for both queries and blob reads', async () => {
    const harness = createHarness({ unitCount: 2, checklistPerUnit: 0 });
    const sharedId = addContent(harness, 'Shared description.');
    harness.snapshot.units[0]!.descriptionContentId = sharedId;
    harness.snapshot.units[1]!.descriptionContentId = sharedId;

    const { result, reads } = preview(harness, {
      expectedVersion: 1,
      units: [
        { id: 'U1', milestoneId: 'M1', description: 'Shared description.' },
        {
          id: 'U2',
          milestoneId: 'M1',
          description: 'Changed description.',
          conditions: [
            {
              condition: KFACTORY_WORK_ITEM_STATE_CONDITION,
              workItemId: 'U1',
              state: 'done',
            },
          ],
        },
      ],
    });

    expect(await result).toEqual({
      status: 'preview',
      preview: expect.objectContaining({
        changed: true,
        changes: [{ kind: 'unit', id: 'U2', action: 'updated', fields: ['description'] }],
      }),
    });
    expect(harness.contentQueryIds).toEqual([[sharedId]]);
    expect(reads).toEqual([`content/${sharedId}`]);
  });
});

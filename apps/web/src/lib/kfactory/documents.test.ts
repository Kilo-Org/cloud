// @jest-own-postgres
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { createKFactoryConfiguration } from './configurations';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import {
  KFactoryDocumentCursorError,
  MAX_KFACTORY_DOCUMENTS_PER_TASK,
  MAX_KFACTORY_DOCUMENTS_PER_UNIT,
  createKFactoryDocument,
  createKFactoryDocumentInputSchema,
  downloadKFactoryDocumentRevision,
  getKFactoryDocument,
  getKFactoryDocumentRevisionDownloadMetadata,
  listKFactoryDocuments,
  readKFactoryDocumentRevision,
  retireKFactoryDocument,
  reviseKFactoryDocument,
  reviseKFactoryDocumentInputSchema,
} from './documents';
import { hashKFactoryRequest } from './idempotency';
import { readKFactoryJournalPage } from './journal';
import { createKFactoryTestDatabase, type KFactoryTestDatabase } from '@/tests/helpers/kfactory-db';
import { contentVersions, documentRevisions, documents, idempotencyRecords } from './schema';
import { createKFactoryTask, reviseKFactoryTask } from './tasks';
import type { KFactoryWorkflowDefinition } from './workflows';
import { prdDrivenWorkflow, quickFixWorkflow } from './workflows.fixture';

jest.setTimeout(60_000);

function memoryStore(options: { failPutText?: string; beforePut?: () => Promise<void> } = {}) {
  const objects = new Map<string, string>();
  let puts = 0;
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      puts += 1;
      await options.beforePut?.();
      objects.set(key, text);
      if (options.failPutText === text) throw new Error('Blob write confirmation failed');
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { objects, store, puts: () => puts };
}

async function createConfigurationPin(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  workflow: KFactoryWorkflowDefinition
) {
  const result = await createKFactoryConfiguration(db, store, {
    ownerId,
    idempotencyKey: `doc-config-${randomUUID()}`,
    workflow,
  });
  if (result.status !== 'applied') throw new Error('Expected applied configuration create');
  return {
    configurationId: result.response.id,
    configurationRevisionId: result.response.currentRevisionId,
  };
}

async function createTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  workflow: KFactoryWorkflowDefinition,
  unitIds: string[] = ['A', 'B']
) {
  const pin = await createConfigurationPin(db, store, ownerId, workflow);
  const result = await createKFactoryTask(db, store, {
    ownerId,
    idempotencyKey: `doc-task-${randomUUID()}`,
    input: {
      ...pin,
      prompt: 'Task with private documents.',
      units: unitIds.map(id => ({ id, description: `Work unit ${id}.` })),
    },
  });
  if (result.status !== 'applied') throw new Error('Expected applied task create');
  return { task: result.response, pin };
}

async function appliedCreate(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  input: Parameters<typeof createKFactoryDocument>[2]['input'],
  idempotencyKey = `doc-create-${randomUUID()}`
) {
  const result = await createKFactoryDocument(db, store, {
    ownerId,
    taskId,
    idempotencyKey,
    input,
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied document create, got ${result.status}`);
  }
  return result.response;
}

async function appliedRevise(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  input: Parameters<typeof reviseKFactoryDocument>[2]['input'],
  idempotencyKey = `doc-revise-${randomUUID()}`
) {
  const result = await reviseKFactoryDocument(db, store, {
    ownerId,
    taskId,
    documentId,
    idempotencyKey,
    input,
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied document revise, got ${result.status}`);
  }
  return result.response;
}

async function appliedRetire(
  db: KFactoryDatabase,
  ownerId: string,
  taskId: string,
  documentId: string,
  expectedVersion: number,
  idempotencyKey = `doc-retire-${randomUUID()}`
) {
  const result = await retireKFactoryDocument(db, {
    ownerId,
    taskId,
    documentId,
    idempotencyKey,
    input: { expectedVersion },
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied document retire, got ${result.status}`);
  }
  return result.response;
}

async function readDownloadText(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  const download = await downloadKFactoryDocumentRevision(
    db,
    store,
    ownerId,
    taskId,
    documentId,
    revisionId
  );
  if (!download) throw new Error('Expected document download');
  const bytes = new Uint8Array(await new Response(download.stream).arrayBuffer());
  return {
    text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    fileName: download.fileName,
    mediaType: download.mediaType,
  };
}

async function contentStates(db: KFactoryDatabase, ownerId: string) {
  return db
    .select({ id: contentVersions.id, state: contentVersions.state })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
}

function errorMessage(error: unknown) {
  if (error && typeof error === 'object' && 'cause' in error) {
    const cause = (error as { cause?: { message?: unknown } }).cause;
    if (typeof cause?.message === 'string') return cause.message;
  }
  return error instanceof Error ? error.message : String(error);
}

describe('KFactory task documents with real PostgreSQL', () => {
  let testDatabase: KFactoryTestDatabase | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;

  beforeAll(async () => {
    testDatabase = await createKFactoryTestDatabase('factory_documents_test');
    pool = testDatabase.pool;
    db = testDatabase.db;
  });

  afterAll(async () => {
    await testDatabase?.cleanup();
  });

  it('saves, lists and revises Markdown, YAML, JSON and free text documents with roles and scopes', async () => {
    const { store, objects } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const otherOwnerId = `doc-other-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    const { task: emptyTask } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const objectsBeforeDocuments = objects.size;

    const prdOriginal = '# Feature PRD\n\nПривет, мир.\n\n- Item one\n- Item two\n';
    const prd = await appliedCreate(db, store, ownerId, task.id, {
      name: 'docs/prd.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: prdOriginal,
    });
    expect(prd).toMatchObject({
      taskId: task.id,
      scope: 'task',
      unitId: null,
      name: 'docs/prd.md',
      version: 1,
      retiredAt: null,
    });
    expect(prd.currentRevision).toMatchObject({
      version: 1,
      role: 'prd',
      mediaType: 'text/markdown',
      createdBy: ownerId,
    });
    expect(JSON.stringify(prd)).not.toContain('Привет');

    const contractOriginal = 'openapi: 3.1.0\ninfo:\n  title: Private contract\n';
    const contract = await appliedCreate(db, store, ownerId, task.id, {
      name: 'contract.yaml',
      unitId: 'A',
      role: 'contract',
      mediaType: 'application/yaml',
      content: contractOriginal,
    });
    expect(contract).toMatchObject({
      scope: 'unit',
      unitId: 'A',
      version: 1,
    });
    expect(contract.currentRevision).toMatchObject({
      role: 'contract',
      mediaType: 'application/yaml',
    });

    const jsonOriginal = '{"version":1,"enabled":true}';
    const json = await appliedCreate(db, store, ownerId, task.id, {
      name: 'data/config.json',
      mediaType: 'application/json',
      content: jsonOriginal,
    });

    const textOriginal = 'Validation note:\nall checks passed.\n';
    const note = await appliedCreate(db, store, ownerId, task.id, {
      name: 'validation.txt',
      unitId: 'B',
      role: 'validation-note',
      content: textOriginal,
    });
    expect(note.currentRevision).toMatchObject({
      role: 'validation-note',
      mediaType: 'text/plain',
    });

    const mismatchError = await db
      .update(documents)
      .set({ currentRevisionId: contract.currentRevision.id })
      .where(eq(documents.id, prd.id))
      .then(
        () => null,
        error => error
      );
    expect(errorMessage(mismatchError)).toMatch(
      /factory_documents_current_revision_fk|foreign key/i
    );
    expect(
      (await getKFactoryDocument(db, store, ownerId, task.id, prd.id))?.currentRevision.id
    ).toBe(prd.currentRevision.id);

    const all = await listKFactoryDocuments(db, ownerId, task.id);
    expect(all).toEqual({
      status: 'ok',
      documents: [contract, json, prd, note],
      nextCursor: null,
    });
    const taskScope = await listKFactoryDocuments(db, ownerId, task.id, { unitId: 'B' });
    expect(taskScope).toEqual({
      status: 'ok',
      documents: [note],
      nextCursor: null,
    });
    const byRole = await listKFactoryDocuments(db, ownerId, task.id, { role: 'prd' });
    expect(byRole).toEqual({ status: 'ok', documents: [prd], nextCursor: null });

    const taskRead = await getKFactoryDocument(db, store, ownerId, task.id, prd.id);
    expect(taskRead).toMatchObject({
      ...prd,
      content: prdOriginal,
      revisions: [
        {
          id: prd.currentRevision.id,
          version: 1,
          role: 'prd',
          mediaType: 'text/markdown',
          createdBy: ownerId,
        },
      ],
    });
    const prdRevision = await readKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      prd.id,
      prd.currentRevision.id
    );
    expect(prdRevision).toMatchObject({
      id: prd.currentRevision.id,
      documentId: prd.id,
      taskId: task.id,
      version: 1,
      role: 'prd',
      mediaType: 'text/markdown',
      content: prdOriginal,
      createdBy: ownerId,
    });

    const prdUpdated = '# Feature PRD\n\nRevised private body.\n';
    const prdV2 = await appliedRevise(db, store, ownerId, task.id, prd.id, {
      expectedVersion: 1,
      content: prdUpdated,
    });
    expect(prdV2).toMatchObject({ version: 2 });
    expect(prdV2.currentRevision).toMatchObject({
      version: 2,
      role: 'prd',
      mediaType: 'text/markdown',
    });
    expect(prdV2.currentRevision.id).not.toBe(prd.currentRevision.id);

    const contractUpdated = 'openapi: 3.1.0\ninfo:\n  title: Revised contract\n';
    const contractV2 = await appliedRevise(db, store, ownerId, task.id, contract.id, {
      expectedVersion: 1,
      content: contractUpdated,
      mediaType: 'text/yaml',
    });
    expect(contractV2.currentRevision).toMatchObject({
      version: 2,
      role: 'contract',
      mediaType: 'text/yaml',
    });

    const jsonUpdated = '{"version":2,"enabled":false}';
    const jsonV2 = await appliedRevise(db, store, ownerId, task.id, json.id, {
      expectedVersion: 1,
      content: jsonUpdated,
    });
    expect(jsonV2.version).toBe(2);
    const noteUpdated = 'Validation note:\nrerun completed.\n';
    const noteV2 = await appliedRevise(db, store, ownerId, task.id, note.id, {
      expectedVersion: 1,
      content: noteUpdated,
    });
    expect(noteV2.currentRevision.mediaType).toBe('text/plain');

    const updatedRead = await getKFactoryDocument(db, store, ownerId, task.id, prd.id);
    expect(updatedRead?.content).toBe(prdUpdated);
    expect(updatedRead?.revisions.map(entry => entry.version)).toEqual([1, 2]);
    const oldRevision = await readKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      prd.id,
      prd.currentRevision.id
    );
    expect(oldRevision?.content).toBe(prdOriginal);
    const newRevision = await readKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      prd.id,
      prdV2.currentRevision.id
    );
    expect(newRevision?.content).toBe(prdUpdated);
    expect(
      await readDownloadText(db, store, ownerId, task.id, prd.id, prd.currentRevision.id)
    ).toEqual({
      text: prdOriginal,
      fileName: 'prd.md',
      mediaType: 'text/markdown',
    });
    expect(
      await readDownloadText(db, store, ownerId, task.id, prd.id, prdV2.currentRevision.id)
    ).toEqual({
      text: prdUpdated,
      fileName: 'prd.md',
      mediaType: 'text/markdown',
    });
    expect(
      await getKFactoryDocumentRevisionDownloadMetadata(
        db,
        ownerId,
        task.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toEqual({ fileName: 'prd.md', mediaType: 'text/markdown' });
    expect(
      await getKFactoryDocumentRevisionDownloadMetadata(
        db,
        otherOwnerId,
        task.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    expect(
      await getKFactoryDocumentRevisionDownloadMetadata(
        db,
        ownerId,
        emptyTask.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    expect(
      await getKFactoryDocumentRevisionDownloadMetadata(db, ownerId, task.id, prd.id, randomUUID())
    ).toBeNull();
    const pendingContentId = randomUUID();
    await db.insert(contentVersions).values({
      id: pendingContentId,
      ownerId,
      objectKey: `content/${pendingContentId}`,
      state: 'pending',
    });
    const [revisionRow] = await db
      .select({ contentId: documentRevisions.contentId })
      .from(documentRevisions)
      .where(eq(documentRevisions.id, prd.currentRevision.id));
    if (!revisionRow) throw new Error('Expected document revision row');
    const originalContentId = revisionRow.contentId;
    await db
      .update(documentRevisions)
      .set({ contentId: pendingContentId })
      .where(eq(documentRevisions.id, prd.currentRevision.id));
    expect(
      await getKFactoryDocumentRevisionDownloadMetadata(
        db,
        ownerId,
        task.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    await db
      .update(documentRevisions)
      .set({ contentId: originalContentId })
      .where(eq(documentRevisions.id, prd.currentRevision.id));
    const contractRead = await getKFactoryDocument(db, store, ownerId, task.id, contract.id);
    expect(contractRead?.content).toBe(contractUpdated);
    const jsonRead = await getKFactoryDocument(db, store, ownerId, task.id, json.id);
    expect(jsonRead?.content).toBe(jsonUpdated);
    const noteRead = await getKFactoryDocument(db, store, ownerId, task.id, note.id);
    expect(noteRead?.content).toBe(noteUpdated);

    expect(objects.size - objectsBeforeDocuments).toBe(8);

    const emptyList = await listKFactoryDocuments(db, ownerId, emptyTask.id);
    expect(emptyList).toEqual({ status: 'ok', documents: [], nextCursor: null });
    const emptyUnitList = await listKFactoryDocuments(db, ownerId, emptyTask.id, { unitId: 'A' });
    expect(emptyUnitList).toEqual({ status: 'ok', documents: [], nextCursor: null });

    expect(await listKFactoryDocuments(db, otherOwnerId, task.id)).toEqual({ status: 'not_found' });
    expect(await getKFactoryDocument(db, store, otherOwnerId, task.id, prd.id)).toBeNull();
    expect(
      await readKFactoryDocumentRevision(
        db,
        store,
        otherOwnerId,
        task.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    expect(
      await downloadKFactoryDocumentRevision(
        db,
        store,
        otherOwnerId,
        task.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId: otherOwnerId,
          taskId: task.id,
          idempotencyKey: `other-${randomUUID()}`,
          input: { name: 'other.md', content: 'Denied.' },
        })
      ).status
    ).toBe('not_found');

    expect(await getKFactoryDocument(db, store, ownerId, emptyTask.id, prd.id)).toBeNull();
    expect(
      await readKFactoryDocumentRevision(
        db,
        store,
        ownerId,
        emptyTask.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    expect(
      await downloadKFactoryDocumentRevision(
        db,
        store,
        ownerId,
        emptyTask.id,
        prd.id,
        prd.currentRevision.id
      )
    ).toBeNull();
    expect(
      (
        await reviseKFactoryDocument(db, store, {
          ownerId,
          taskId: emptyTask.id,
          documentId: prd.id,
          idempotencyKey: `wrong-task-${randomUUID()}`,
          input: { expectedVersion: 2, content: 'Wrong task.' },
        })
      ).status
    ).toBe('not_found');
    expect(
      (
        await retireKFactoryDocument(db, {
          ownerId,
          taskId: emptyTask.id,
          documentId: prd.id,
          idempotencyKey: `wrong-task-${randomUUID()}`,
          input: { expectedVersion: 2 },
        })
      ).status
    ).toBe('not_found');

    const wrongRevision = await readKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      prd.id,
      contract.currentRevision.id
    );
    expect(wrongRevision).toBeNull();
    expect(
      await readKFactoryDocumentRevision(db, store, ownerId, task.id, prd.id, randomUUID())
    ).toBeNull();
  });

  it('retires documents while retaining pinned history, names and downloadable bytes', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    const original = 'Original report body.\n';
    const revised = 'Revised report body.\n';
    const document = await appliedCreate(db, store, ownerId, task.id, {
      name: 'reports/summary.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: original,
    });
    const second = await appliedRevise(db, store, ownerId, task.id, document.id, {
      expectedVersion: 1,
      content: revised,
    });
    const retired = await appliedRetire(db, ownerId, task.id, document.id, 2);
    expect(retired).toMatchObject({
      id: document.id,
      version: 3,
      retiredAt: expect.any(String),
      currentRevision: {
        id: second.currentRevision.id,
        version: 2,
        role: 'prd',
        mediaType: 'text/markdown',
      },
    });

    expect(await listKFactoryDocuments(db, ownerId, task.id)).toEqual({
      status: 'ok',
      documents: [],
      nextCursor: null,
    });
    expect(await listKFactoryDocuments(db, ownerId, task.id, { status: 'retired' })).toEqual({
      status: 'ok',
      documents: [retired],
      nextCursor: null,
    });
    expect(await listKFactoryDocuments(db, ownerId, task.id, { status: 'all' })).toEqual({
      status: 'ok',
      documents: [retired],
      nextCursor: null,
    });

    const retiredRead = await getKFactoryDocument(db, store, ownerId, task.id, document.id);
    expect(retiredRead).toMatchObject({
      id: document.id,
      version: 3,
      retiredAt: retired.retiredAt,
      content: revised,
    });
    expect(retiredRead?.revisions.map(entry => entry.version)).toEqual([1, 2]);
    expect(
      await readKFactoryDocumentRevision(
        db,
        store,
        ownerId,
        task.id,
        document.id,
        document.currentRevision.id
      )
    ).toMatchObject({ version: 1, content: original });
    expect(
      await readDownloadText(db, store, ownerId, task.id, document.id, document.currentRevision.id)
    ).toEqual({ text: original, fileName: 'summary.md', mediaType: 'text/markdown' });
    expect(
      await readDownloadText(db, store, ownerId, task.id, document.id, second.currentRevision.id)
    ).toEqual({ text: revised, fileName: 'summary.md', mediaType: 'text/markdown' });

    expect(
      (
        await reviseKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          documentId: document.id,
          idempotencyKey: `retired-revise-${randomUUID()}`,
          input: { expectedVersion: 3, content: 'Should not apply.' },
        })
      ).status
    ).toBe('document_retired');
    expect(
      (
        await reviseKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          documentId: document.id,
          idempotencyKey: `stale-revise-${randomUUID()}`,
          input: { expectedVersion: 2, content: 'Stale.' },
        })
      ).status
    ).toBe('stale_version');
    expect(
      (
        await retireKFactoryDocument(db, {
          ownerId,
          taskId: task.id,
          documentId: document.id,
          idempotencyKey: `retired-again-${randomUUID()}`,
          input: { expectedVersion: 3 },
        })
      ).status
    ).toBe('document_retired');

    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `reserved-${randomUUID()}`,
          input: { name: 'reports/summary.md', content: 'Name collision.' },
        })
      ).status
    ).toBe('name_conflict');
    const otherScope = await appliedCreate(db, store, ownerId, task.id, {
      name: 'reports/summary.md',
      unitId: 'A',
      content: 'Same logical name in another scope.',
    });
    expect(otherScope).toMatchObject({ unitId: 'A', name: 'reports/summary.md' });

    const journal = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    const documentJournal = journal.entries
      .filter(entry => entry.documentId === document.id)
      .sort((entryA, entryB) => (entryA.version ?? 0) - (entryB.version ?? 0));
    expect(documentJournal.map(entry => entry.action)).toEqual([
      'create_document',
      'revise_document',
      'retire_document',
    ]);
    expect(documentJournal[0]).toMatchObject({
      taskId: task.id,
      documentId: document.id,
      documentRevisionId: document.currentRevision.id,
      version: 1,
      outcome: 'accepted',
    });
    expect(documentJournal[1]).toMatchObject({
      documentId: document.id,
      documentRevisionId: second.currentRevision.id,
      version: 2,
    });
    expect(documentJournal[2]).toMatchObject({
      documentId: document.id,
      version: 3,
    });
    expect('documentRevisionId' in (documentJournal[2] ?? {})).toBe(false);
    const serializedJournal = JSON.stringify(journal.entries);
    const contentRows = await contentStates(db, ownerId);
    for (const secret of [original, revised, 'Original report body', 'Revised report body']) {
      expect(serializedJournal).not.toContain(secret);
    }
    for (const row of contentRows) {
      expect(serializedJournal).not.toContain(row.id);
    }
    expect(serializedJournal).not.toContain('content/');
  });

  it('preserves UTF-8 BOM content across validation, reads, revisions and downloads', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const original = '\uFEFF# BOM Heading\n\nBody with 日本語 and 😀.\n';
    const updated = '\uFEFF# BOM Revised\n';
    expect(Buffer.from(original, 'utf8').subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(
      createKFactoryDocumentInputSchema.safeParse({
        name: 'bom.md',
        mediaType: 'text/markdown',
        content: original,
      }).success
    ).toBe(true);

    const document = await appliedCreate(db, store, ownerId, task.id, {
      name: 'bom.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: original,
    });
    expect((await getKFactoryDocument(db, store, ownerId, task.id, document.id))?.content).toBe(
      original
    );
    expect(
      (
        await readKFactoryDocumentRevision(
          db,
          store,
          ownerId,
          task.id,
          document.id,
          document.currentRevision.id
        )
      )?.content
    ).toBe(original);
    expect(
      await readDownloadText(db, store, ownerId, task.id, document.id, document.currentRevision.id)
    ).toEqual({ text: original, fileName: 'bom.md', mediaType: 'text/markdown' });
    const rawDownload = await downloadKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      document.id,
      document.currentRevision.id
    );
    if (!rawDownload) throw new Error('Expected document download');
    expect(Buffer.from(await new Response(rawDownload.stream).arrayBuffer())).toEqual(
      Buffer.from(original, 'utf8')
    );

    const revised = await appliedRevise(db, store, ownerId, task.id, document.id, {
      expectedVersion: 1,
      content: updated,
    });
    expect((await getKFactoryDocument(db, store, ownerId, task.id, document.id))?.content).toBe(
      updated
    );
    expect(
      (
        await readKFactoryDocumentRevision(
          db,
          store,
          ownerId,
          task.id,
          document.id,
          document.currentRevision.id
        )
      )?.content
    ).toBe(original);
    expect(
      (
        await readKFactoryDocumentRevision(
          db,
          store,
          ownerId,
          task.id,
          document.id,
          revised.currentRevision.id
        )
      )?.content
    ).toBe(updated);
    const updatedDownload = await downloadKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      document.id,
      revised.currentRevision.id
    );
    if (!updatedDownload) throw new Error('Expected revised document download');
    expect(Buffer.from(await new Response(updatedDownload.stream).arrayBuffer())).toEqual(
      Buffer.from(updated, 'utf8')
    );
  });

  it('stores image documents as base64 and decodes image downloads', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-image-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pngBase64 = pngBytes.toString('base64');
    const image = await appliedCreate(db, store, ownerId, task.id, {
      name: 'img/screenshot.png',
      mediaType: 'image/png',
      content: pngBase64,
    });
    expect(image.currentRevision).toMatchObject({
      version: 1,
      mediaType: 'image/png',
      createdBy: ownerId,
    });

    const read = await getKFactoryDocument(db, store, ownerId, task.id, image.id);
    expect(read?.content).toBe(pngBase64);
    expect(read?.currentRevision.mediaType).toBe('image/png');
    const revision = await readKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      image.id,
      image.currentRevision.id
    );
    expect(revision?.content).toBe(pngBase64);

    const download = await downloadKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      image.id,
      image.currentRevision.id
    );
    if (!download) throw new Error('Expected image document download');
    expect(download.fileName).toBe('screenshot.png');
    expect(download.mediaType).toBe('image/png');
    expect(Buffer.from(await new Response(download.stream).arrayBuffer())).toEqual(pngBytes);
    expect(
      await getKFactoryDocumentRevisionDownloadMetadata(
        db,
        ownerId,
        task.id,
        image.id,
        image.currentRevision.id
      )
    ).toEqual({ fileName: 'screenshot.png', mediaType: 'image/png' });

    const nextBytes = Buffer.from('next image bytes', 'utf8');
    const nextBase64 = nextBytes.toString('base64');
    const revised = await appliedRevise(db, store, ownerId, task.id, image.id, {
      expectedVersion: 1,
      content: nextBase64,
      mediaType: 'image/webp',
    });
    const revisedDownload = await downloadKFactoryDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      image.id,
      revised.currentRevision.id
    );
    if (!revisedDownload) throw new Error('Expected revised image download');
    expect(revisedDownload.mediaType).toBe('image/webp');
    expect(Buffer.from(await new Response(revisedDownload.stream).arrayBuffer())).toEqual(
      nextBytes
    );
  });

  it('enforces name, media, content, role, unit and collision validation', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);

    const invalidNames = [
      '',
      '../secret.md',
      'docs//prd.md',
      '/absolute.md',
      'trailing/',
      'a/./b.md',
      'a/../b.md',
      'a\\b.md',
      '.hidden',
      'name with space.md',
      'name\u0000.md',
      'a'.repeat(201),
      Array.from({ length: 11 }, () => 'a').join('/'),
      `${'a'.repeat(101)}.md`,
    ];
    for (const name of invalidNames) {
      expect(createKFactoryDocumentInputSchema.safeParse({ name, content: 'Body.' }).success).toBe(
        false
      );
    }
    expect(
      createKFactoryDocumentInputSchema.safeParse({
        name: 'docs/2026-12-22/contract_v1.2-final.yaml',
        content: 'Body.',
      }).success
    ).toBe(true);

    const invalidMediaTypes = [
      'application/octet-stream',
      'application/pdf',
      'application/zip',
      'text/plain; charset=utf-8',
      'Text/Plain',
      'application/javascript',
    ];
    for (const mediaType of invalidMediaTypes) {
      expect(
        createKFactoryDocumentInputSchema.safeParse({
          name: 'file.txt',
          mediaType,
          content: 'Body.',
        }).success
      ).toBe(false);
    }
    for (const mediaType of [
      'text/plain',
      'text/markdown',
      'text/yaml',
      'text/csv',
      'application/json',
      'application/yaml',
      'application/x-yaml',
      'application/toml',
      'application/vnd.api+json',
      'application/xhtml+xml',
    ]) {
      expect(
        createKFactoryDocumentInputSchema.safeParse({
          name: 'file.txt',
          mediaType,
          content: 'Body.',
        }).success
      ).toBe(true);
    }

    for (const mediaType of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']) {
      expect(
        createKFactoryDocumentInputSchema.safeParse({
          name: 'image.png',
          mediaType,
          content: Buffer.from('image bytes').toString('base64'),
        }).success
      ).toBe(true);
    }
    for (const content of ['', 'Body.', 'aGVsbG8', '!!!!']) {
      expect(
        createKFactoryDocumentInputSchema.safeParse({
          name: 'image.png',
          mediaType: 'image/png',
          content,
        }).success
      ).toBe(false);
    }
    for (const content of ['', 'a\u0000b', 'lone\ud800surrogate', 'x'.repeat(1_000_001)]) {
      expect(
        createKFactoryDocumentInputSchema.safeParse({ name: 'file.txt', content }).success
      ).toBe(false);
    }
    expect(
      createKFactoryDocumentInputSchema.safeParse({
        name: 'file.txt',
        content: 'Unicode: 日本語 😀\nTabs\tand newlines\r\n',
      }).success
    ).toBe(true);
    expect(
      reviseKFactoryDocumentInputSchema.safeParse({
        expectedVersion: 1,
        content: 'Body.',
        role: null,
      }).success
    ).toBe(true);
    expect(
      reviseKFactoryDocumentInputSchema.safeParse({
        expectedVersion: 0,
        content: 'Body.',
      }).success
    ).toBe(false);

    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `unknown-unit-${randomUUID()}`,
          input: { name: 'unit-doc.md', unitId: 'C', content: 'Unknown unit.' },
        })
      ).status
    ).toBe('invalid_request');
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `unknown-role-${randomUUID()}`,
          input: { name: 'role-doc.md', role: 'other', content: 'Unknown role.' },
        })
      ).status
    ).toBe('invalid_request');

    const first = await appliedCreate(db, store, ownerId, task.id, {
      name: 'shared.md',
      role: 'prd',
      content: 'Task scope.',
    });
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `collision-${randomUUID()}`,
          input: { name: 'shared.md', content: 'Task collision.' },
        })
      ).status
    ).toBe('name_conflict');
    const unitA = await appliedCreate(db, store, ownerId, task.id, {
      name: 'shared.md',
      unitId: 'A',
      role: 'contract',
      content: 'Unit A.',
    });
    const unitB = await appliedCreate(db, store, ownerId, task.id, {
      name: 'shared.md',
      unitId: 'B',
      role: 'validation-note',
      content: 'Unit B.',
    });
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `unit-collision-${randomUUID()}`,
          input: { name: 'shared.md', unitId: 'A', content: 'Unit A collision.' },
        })
      ).status
    ).toBe('name_conflict');

    const cleared = await appliedRevise(db, store, ownerId, task.id, first.id, {
      expectedVersion: 1,
      content: 'Task scope without role.',
      role: null,
    });
    expect(cleared.currentRevision.role).toBeNull();
    const reassigned = await appliedRevise(db, store, ownerId, task.id, unitA.id, {
      expectedVersion: 1,
      content: 'Unit A with changed role.',
      role: 'prd',
    });
    expect(reassigned.currentRevision.role).toBe('prd');
    expect(
      (
        await reviseKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          documentId: unitB.id,
          idempotencyKey: `bad-role-revise-${randomUUID()}`,
          input: { expectedVersion: 1, content: 'Bad role.', role: 'other' },
        })
      ).status
    ).toBe('invalid_request');

    const quickPin = await createConfigurationPin(db, store, ownerId, quickFixWorkflow);
    const taskBeforeRepin = await getKFactoryDocument(db, store, ownerId, task.id, unitA.id);
    expect(taskBeforeRepin?.currentRevision.role).toBe('prd');
    const repinned = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `repin-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        configurationId: quickPin.configurationId,
        configurationRevisionId: quickPin.configurationRevisionId,
      },
    });
    expect(repinned.status).toBe('applied');
    expect(
      (
        await reviseKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          documentId: unitA.id,
          idempotencyKey: `repin-role-${randomUUID()}`,
          input: { expectedVersion: 2, content: 'Retained undeclared role.' },
        })
      ).status
    ).toBe('invalid_request');
    const afterRepin = await appliedRevise(db, store, ownerId, task.id, unitA.id, {
      expectedVersion: 2,
      content: 'Cleared role after repin.',
      role: null,
    });
    expect(afterRepin.currentRevision.role).toBeNull();

    expect(await listKFactoryDocuments(db, ownerId, task.id, { unitId: 'C' })).toEqual({
      status: 'not_found',
    });
    expect(await listKFactoryDocuments(db, ownerId, task.id, { unitId: 'bad id' })).toEqual({
      status: 'invalid_request',
    });
    expect(await listKFactoryDocuments(db, ownerId, task.id, { role: 'Bad_Role' })).toEqual({
      status: 'invalid_request',
    });
    expect(await listKFactoryDocuments(db, ownerId, task.id, { limit: 0 })).toEqual({
      status: 'invalid_request',
    });
    expect(await listKFactoryDocuments(db, ownerId, task.id, { limit: 101 })).toEqual({
      status: 'invalid_request',
    });

    const { task: quickTask } = await createTask(db, store, ownerId, quickFixWorkflow, ['A']);
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: quickTask.id,
          idempotencyKey: `no-roles-${randomUUID()}`,
          input: { name: 'plain.txt', role: 'prd', content: 'Role not declared.' },
        })
      ).status
    ).toBe('invalid_request');
    const plain = await appliedCreate(db, store, ownerId, quickTask.id, {
      name: 'plain.txt',
      content: 'No role required.',
    });
    expect(plain.currentRevision.role).toBeNull();
  });

  it('paginates with cursor scoping across filters and tasks', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    const { task: otherTask } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const created = [];
    for (const [name, unitId, role] of [
      ['alpha.md', undefined, 'prd'],
      ['beta.md', 'A', 'contract'],
      ['gamma.md', 'B', 'validation-note'],
      ['delta.md', undefined, 'prd'],
      ['epsilon.md', 'A', 'contract'],
    ] as const) {
      created.push(
        await appliedCreate(db, store, ownerId, task.id, {
          name,
          ...(unitId !== undefined ? { unitId } : {}),
          ...(role !== undefined ? { role } : {}),
          content: `Body for ${name}`,
        })
      );
    }
    await appliedCreate(db, store, ownerId, otherTask.id, {
      name: 'other.md',
      content: 'Other task.',
    });

    const firstPage = await listKFactoryDocuments(db, ownerId, task.id, { limit: 2 });
    if (firstPage.status !== 'ok') throw new Error('Expected first page');
    expect(firstPage.documents.map(document => document.name)).toEqual(['alpha.md', 'beta.md']);
    expect(firstPage.nextCursor).toBe(firstPage.documents[1]?.id);
    const secondPage = await listKFactoryDocuments(db, ownerId, task.id, {
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    if (secondPage.status !== 'ok') throw new Error('Expected second page');
    expect(secondPage.documents.map(document => document.name)).toEqual(['delta.md', 'epsilon.md']);
    const thirdPage = await listKFactoryDocuments(db, ownerId, task.id, {
      limit: 2,
      cursor: secondPage.nextCursor,
    });
    expect(thirdPage).toEqual({
      status: 'ok',
      documents: [created[2]],
      nextCursor: null,
    });

    const unitPage = await listKFactoryDocuments(db, ownerId, task.id, { unitId: 'A', limit: 1 });
    if (unitPage.status !== 'ok') throw new Error('Expected unit page');
    expect(unitPage.documents.map(document => document.name)).toEqual(['beta.md']);
    const unitSecond = await listKFactoryDocuments(db, ownerId, task.id, {
      unitId: 'A',
      limit: 1,
      cursor: unitPage.nextCursor,
    });
    if (unitSecond.status !== 'ok') throw new Error('Expected second unit page');
    expect(unitSecond.documents.map(document => document.name)).toEqual(['epsilon.md']);
    expect(unitSecond.nextCursor).toBeNull();

    for (const invalid of [
      () => listKFactoryDocuments(db, ownerId, otherTask.id, { cursor: firstPage.nextCursor }),
      () =>
        listKFactoryDocuments(db, ownerId, task.id, {
          unitId: 'B',
          cursor: unitPage.nextCursor,
        }),
      () =>
        listKFactoryDocuments(db, ownerId, task.id, {
          role: 'prd',
          cursor: unitPage.nextCursor,
        }),
      () =>
        listKFactoryDocuments(db, ownerId, task.id, {
          status: 'retired',
          cursor: firstPage.nextCursor,
        }),
      () => listKFactoryDocuments(db, ownerId, task.id, { cursor: 'not-a-uuid' }),
    ]) {
      await expect(invalid()).rejects.toBeInstanceOf(KFactoryDocumentCursorError);
    }
    await expect(
      listKFactoryDocuments(db, ownerId, otherTask.id, {
        cursor: unitPage.nextCursor,
      })
    ).rejects.toBeInstanceOf(KFactoryDocumentCursorError);
    const broadened = await listKFactoryDocuments(db, ownerId, task.id, {
      cursor: unitPage.nextCursor,
    });
    expect(broadened).toEqual({
      status: 'ok',
      documents: [created[3], created[4], created[2]],
      nextCursor: null,
    });
  });

  it('replays idempotent writes, resolves concurrent stale edits and cleans failed uploads', async () => {
    const failText = 'Content whose upload will fail.';
    const { store, objects } = memoryStore({ failPutText: failText });
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    const initialContentCount = (await contentStates(db, ownerId)).length;

    const createKey = `create-replay-${randomUUID()}`;
    const createInput = {
      name: 'race.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: 'First content.',
    };
    const firstCreate = await createKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: createKey,
      input: createInput,
    });
    if (firstCreate.status !== 'applied') throw new Error('Expected applied create');
    const [stored] = await db
      .select({ requestHash: idempotencyRecords.requestHash })
      .from(idempotencyRecords)
      .where(eq(idempotencyRecords.key, createKey));
    expect(stored.requestHash).toBe(
      hashKFactoryRequest({ ...createInput, taskId: task.id, unitId: null })
    );
    const replayCreate = await createKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: createKey,
      input: { ...createInput, milestoneId: null },
    });
    expect(replayCreate).toEqual({ status: 'replayed', response: firstCreate.response });
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: createKey,
          input: { ...createInput, content: 'Changed content.' },
        })
      ).status
    ).toBe('conflict');

    const documentId = firstCreate.response.id;
    const initialDocs = await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.ownerId, ownerId));
    expect(initialDocs).toHaveLength(1);
    expect(await contentStates(db, ownerId)).toHaveLength(initialContentCount + 1);
    expect((await contentStates(db, ownerId)).filter(row => row.state !== 'ready')).toEqual([]);

    const reviseKey = `revise-replay-${randomUUID()}`;
    const reviseInput = { expectedVersion: 1, content: 'Second content.' };
    const firstRevise = await reviseKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      documentId,
      idempotencyKey: reviseKey,
      input: reviseInput,
    });
    if (firstRevise.status !== 'applied') throw new Error('Expected applied revise');
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId,
        idempotencyKey: reviseKey,
        input: reviseInput,
      })
    ).toEqual({ status: 'replayed', response: firstRevise.response });
    expect(
      (
        await reviseKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          documentId,
          idempotencyKey: reviseKey,
          input: { expectedVersion: 1, content: 'Different second content.' },
        })
      ).status
    ).toBe('conflict');

    const retireKey = `retire-replay-${randomUUID()}`;
    const retireInput = { expectedVersion: 2 };
    const firstRetire = await retireKFactoryDocument(db, {
      ownerId,
      taskId: task.id,
      documentId,
      idempotencyKey: retireKey,
      input: retireInput,
    });
    if (firstRetire.status !== 'applied') throw new Error('Expected applied retire');
    expect(
      await retireKFactoryDocument(db, {
        ownerId,
        taskId: task.id,
        documentId,
        idempotencyKey: retireKey,
        input: retireInput,
      })
    ).toEqual({ status: 'replayed', response: firstRetire.response });
    expect(
      (
        await retireKFactoryDocument(db, {
          ownerId,
          taskId: task.id,
          documentId,
          idempotencyKey: retireKey,
          input: { expectedVersion: 1 },
        })
      ).status
    ).toBe('conflict');

    const failCreateResult = createKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `fail-create-${randomUUID()}`,
      input: { name: 'failed.md', content: failText },
    });
    await expect(failCreateResult).rejects.toThrow('Blob write confirmation failed');
    expect(
      (await db.select({ id: documents.id }).from(documents).where(eq(documents.ownerId, ownerId)))
        .length
    ).toBe(1);
    expect((await contentStates(db, ownerId)).filter(row => row.state !== 'ready')).toEqual([]);
    expect([...objects.values()].filter(text => text === failText)).toEqual([]);

    const retryFailCreate = await appliedCreate(db, store, ownerId, task.id, {
      name: 'failed.md',
      content: 'Recovered create content.',
    });
    expect(retryFailCreate.name).toBe('failed.md');

    const failReviseResult = reviseKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      documentId: retryFailCreate.id,
      idempotencyKey: `fail-revise-${randomUUID()}`,
      input: { expectedVersion: 1, content: failText },
    });
    await expect(failReviseResult).rejects.toThrow('Blob write confirmation failed');
    const unchanged = await getKFactoryDocument(db, store, ownerId, task.id, retryFailCreate.id);
    expect(unchanged).toMatchObject({ version: 1, content: 'Recovered create content.' });
    expect(unchanged?.revisions).toHaveLength(1);
    expect((await contentStates(db, ownerId)).filter(row => row.state !== 'ready')).toEqual([]);
    expect([...objects.values()].filter(text => text === failText)).toEqual([]);

    const recovered = await appliedRevise(db, store, ownerId, task.id, retryFailCreate.id, {
      expectedVersion: 1,
      content: 'Recovered revise content.',
    });
    expect(recovered).toMatchObject({ version: 2 });

    const { task: raceTask } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const raceDocument = await appliedCreate(db, store, ownerId, raceTask.id, {
      name: 'concurrent.md',
      content: 'Concurrent v1.',
    });
    const [editA, editB] = await Promise.all([
      reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: raceTask.id,
        documentId: raceDocument.id,
        idempotencyKey: `race-a-${randomUUID()}`,
        input: { expectedVersion: 1, content: 'Concurrent A.' },
      }),
      reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: raceTask.id,
        documentId: raceDocument.id,
        idempotencyKey: `race-b-${randomUUID()}`,
        input: { expectedVersion: 1, content: 'Concurrent B.' },
      }),
    ]);
    const statuses = [editA.status, editB.status].sort();
    expect(statuses).toEqual(['applied', 'stale_version']);
    const winner =
      editA.status === 'applied'
        ? editA.response
        : editB.status === 'applied'
          ? editB.response
          : null;
    if (!winner) throw new Error('Expected one concurrent winner');
    const raceRead = await getKFactoryDocument(db, store, ownerId, raceTask.id, raceDocument.id);
    expect(raceRead).toMatchObject({
      version: 2,
      currentRevision: { id: winner.currentRevision.id, version: 2 },
    });
    expect(raceRead?.revisions.map(entry => entry.version)).toEqual([1, 2]);
    const losingResult = editA.status === 'stale_version' ? editA : editB;
    expect(losingResult.status).toBe('stale_version');
    const raceJournal = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: raceTask.id,
      limit: 100,
    });
    expect(
      raceJournal.entries.filter(
        entry => entry.documentId === raceDocument.id && entry.action === 'revise_document'
      )
    ).toHaveLength(1);
    const retry = await appliedRevise(db, store, ownerId, raceTask.id, raceDocument.id, {
      expectedVersion: 2,
      content: 'Retried after stale.',
    });
    expect(retry).toMatchObject({ version: 3 });

    const { task: replayTask } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const contentBeforeConcurrentReplay = (await contentStates(db, ownerId)).length;
    const concurrentKey = `concurrent-create-${randomUUID()}`;
    const concurrentInput = {
      name: 'concurrent-replay.md',
      role: 'prd',
      content: 'Concurrent create content.',
    };
    const [concurrentA, concurrentB] = await Promise.all([
      createKFactoryDocument(db, store, {
        ownerId,
        taskId: replayTask.id,
        idempotencyKey: concurrentKey,
        input: concurrentInput,
      }),
      createKFactoryDocument(db, store, {
        ownerId,
        taskId: replayTask.id,
        idempotencyKey: concurrentKey,
        input: concurrentInput,
      }),
    ]);
    expect([concurrentA.status, concurrentB.status].sort()).toEqual(['applied', 'replayed']);
    if (concurrentA.status !== 'applied' && concurrentA.status !== 'replayed') {
      throw new Error(`Expected concurrent replay, got ${concurrentA.status}`);
    }
    if (concurrentB.status !== 'applied' && concurrentB.status !== 'replayed') {
      throw new Error(`Expected concurrent replay, got ${concurrentB.status}`);
    }
    expect(concurrentA.response).toEqual(concurrentB.response);
    expect(await listKFactoryDocuments(db, ownerId, replayTask.id)).toEqual({
      status: 'ok',
      documents: [concurrentA.response],
      nextCursor: null,
    });
    expect(await contentStates(db, ownerId)).toHaveLength(contentBeforeConcurrentReplay + 1);
  });

  it('prefers create replay over later task edits and revalidates task scope inside writes', async () => {
    const { store, objects } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    const quickPin = await createConfigurationPin(db, store, ownerId, quickFixWorkflow);
    const createKey = `replay-after-edit-${randomUUID()}`;
    const createInput = {
      name: 'contract.yaml',
      unitId: 'A',
      role: 'contract',
      mediaType: 'application/yaml',
      content: 'openapi: 3.1.0\ninfo:\n  title: Replayed contract\n',
    };
    const original = await appliedCreate(db, store, ownerId, task.id, createInput, createKey);

    const repinned = await reviseKFactoryTask(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `scope-edit-${randomUUID()}`,
      input: {
        expectedVersion: 1,
        configurationId: quickPin.configurationId,
        configurationRevisionId: quickPin.configurationRevisionId,
        units: [{ id: 'B', description: 'Work unit B.' }],
      },
    });
    expect(repinned.status).toBe('applied');

    expect(
      await createKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        idempotencyKey: createKey,
        input: createInput,
      })
    ).toEqual({ status: 'replayed', response: original });
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: createKey,
          input: { ...createInput, content: 'Changed contract.' },
        })
      ).status
    ).toBe('conflict');
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `fresh-after-edit-${randomUUID()}`,
          input: createInput,
        })
      ).status
    ).toBe('invalid_request');

    let beforePutAction: (() => Promise<void>) | undefined;
    const hookedStore: KFactoryBlobStore = {
      ...store,
      put: async (key, text) => {
        const action = beforePutAction;
        beforePutAction = undefined;
        if (action) await action();
        await store.put(key, text);
      },
    };
    const { task: raceTask } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    beforePutAction = async () => {
      const result = await reviseKFactoryTask(db, store, {
        ownerId,
        taskId: raceTask.id,
        idempotencyKey: `race-scope-edit-${randomUUID()}`,
        input: {
          expectedVersion: 1,
          configurationId: quickPin.configurationId,
          configurationRevisionId: quickPin.configurationRevisionId,
          units: [{ id: 'B', description: 'Work unit B.' }],
        },
      });
      expect(result.status).toBe('applied');
    };
    const racedCreate = await createKFactoryDocument(db, hookedStore, {
      ownerId,
      taskId: raceTask.id,
      idempotencyKey: `race-create-${randomUUID()}`,
      input: { name: 'raced.txt', unitId: 'A', content: 'Stale unit scope.' },
    });
    expect(racedCreate.status).toBe('invalid_request');
    expect(await listKFactoryDocuments(db, ownerId, raceTask.id)).toEqual({
      status: 'ok',
      documents: [],
      nextCursor: null,
    });
    expect([...objects.values()]).not.toContain('Stale unit scope.');

    const { task: reviseTask } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const reviseDoc = await appliedCreate(db, store, ownerId, reviseTask.id, {
      name: 'revise.md',
      role: 'prd',
      mediaType: 'text/markdown',
      content: 'Original role content.',
    });
    beforePutAction = async () => {
      const result = await reviseKFactoryTask(db, store, {
        ownerId,
        taskId: reviseTask.id,
        idempotencyKey: `race-role-edit-${randomUUID()}`,
        input: {
          expectedVersion: 1,
          configurationId: quickPin.configurationId,
          configurationRevisionId: quickPin.configurationRevisionId,
        },
      });
      expect(result.status).toBe('applied');
    };
    const racedRevise = await reviseKFactoryDocument(db, hookedStore, {
      ownerId,
      taskId: reviseTask.id,
      documentId: reviseDoc.id,
      idempotencyKey: `race-revise-${randomUUID()}`,
      input: { expectedVersion: 1, content: 'Stale role content.' },
    });
    expect(racedRevise.status).toBe('invalid_request');
    const unchanged = await getKFactoryDocument(db, store, ownerId, reviseTask.id, reviseDoc.id);
    expect(unchanged).toMatchObject({
      version: 1,
      content: 'Original role content.',
    });
    expect(unchanged?.revisions).toHaveLength(1);
    expect([...objects.values()]).not.toContain('Stale role content.');
    const contentRows = await contentStates(db, ownerId);
    expect(contentRows.filter(row => row.state !== 'ready')).toEqual([]);
  });

  it('rechecks milestone membership under the task lock but preserves existing history and replays', async () => {
    const { store, objects } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const pin = await createConfigurationPin(db, store, ownerId, prdDrivenWorkflow);
    const task = await createKFactoryTask(db, store, {
      ownerId,
      idempotencyKey: 'outline-task',
      input: { ...pin, prompt: 'Plan.', milestones: [{ id: 'M.1', outline: true }] },
    });
    if (task.status !== 'applied') throw new Error('Expected task');
    const taskId = task.response.id;
    const input = { name: 'plan.md', content: 'Plan v1.', milestoneId: 'M.1' };
    const original = await appliedCreate(db, store, ownerId, taskId, input, 'plan');
    await expect(
      pool!.query("update factory.documents set unit_id = 'A' where id = $1", [original.id])
    ).rejects.toThrow(/factory_document_milestone/);
    const raced = await createKFactoryDocument(
      db,
      {
        ...store,
        put: async (key, text) => {
          await store.put(key, text);
          const edit = await reviseKFactoryTask(db, store, {
            ownerId,
            taskId,
            idempotencyKey: 'remove',
            input: { expectedVersion: 1, milestones: [] },
          });
          expect(edit.status).toBe('applied');
        },
      },
      {
        ownerId,
        taskId,
        idempotencyKey: 'race',
        input: { ...input, name: 'race.md', content: 'Stale scope.' },
      }
    );
    expect(raced).toEqual({ status: 'invalid_request' });
    expect([...objects.values()]).not.toContain('Stale scope.');
    expect(await listKFactoryDocuments(db, ownerId, taskId, { milestoneId: 'M.1' })).toEqual({
      status: 'not_found',
    });
    expect(await listKFactoryDocuments(db, ownerId, taskId)).toEqual({
      status: 'ok',
      documents: [original],
      nextCursor: null,
    });
    expect(
      await createKFactoryDocument(db, store, { ownerId, taskId, input, idempotencyKey: 'plan' })
    ).toEqual({ status: 'replayed', response: original });
    expect(await getKFactoryDocument(db, store, ownerId, taskId, original.id)).toMatchObject({
      ...original,
      content: input.content,
    });
  });

  it('enforces per-unit and per-task document count limits including retired documents', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    for (let index = 0; index < MAX_KFACTORY_DOCUMENTS_PER_UNIT; index += 1) {
      await appliedCreate(db, store, ownerId, task.id, {
        name: `unit-a-${String(index).padStart(3, '0')}.txt`,
        unitId: 'A',
        content: `Unit A document ${index}.`,
      });
    }
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `unit-limit-${randomUUID()}`,
          input: { name: 'unit-a-overflow.txt', unitId: 'A', content: 'Overflow.' },
        })
      ).status
    ).toBe('limit_reached');
    const unitBDoc = await appliedCreate(db, store, ownerId, task.id, {
      name: 'unit-b-000.txt',
      unitId: 'B',
      content: 'Unit B has its own budget.',
    });
    await appliedRetire(db, ownerId, task.id, unitBDoc.id, 1);
    const afterRetire = await createKFactoryDocument(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `unit-limit-retired-${randomUUID()}`,
      input: { name: 'unit-b-001.txt', unitId: 'B', content: 'Retired rows still count.' },
    });
    if (afterRetire.status !== 'applied') throw new Error('Expected second unit B document');
    for (let attempt = 0; attempt < MAX_KFACTORY_DOCUMENTS_PER_UNIT - 2; attempt += 1) {
      await appliedCreate(db, store, ownerId, task.id, {
        name: `unit-b-${String(attempt + 2).padStart(3, '0')}.txt`,
        unitId: 'B',
        content: `Unit B document ${attempt + 2}.`,
      });
    }
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `unit-b-limit-${randomUUID()}`,
          input: { name: 'unit-b-overflow.txt', unitId: 'B', content: 'Overflow.' },
        })
      ).status
    ).toBe('limit_reached');

    const taskDocsCreated = MAX_KFACTORY_DOCUMENTS_PER_UNIT * 2;
    for (let index = taskDocsCreated; index < MAX_KFACTORY_DOCUMENTS_PER_TASK; index += 1) {
      await appliedCreate(db, store, ownerId, task.id, {
        name: `task-${String(index).padStart(3, '0')}.txt`,
        content: `Task document ${index}.`,
      });
    }
    expect(
      (
        await createKFactoryDocument(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `task-limit-${randomUUID()}`,
          input: { name: 'task-overflow.txt', content: 'Overflow.' },
        })
      ).status
    ).toBe('limit_reached');
    const listed = await listKFactoryDocuments(db, ownerId, task.id, { limit: 100 });
    if (listed.status !== 'ok') throw new Error('Expected listed documents');
    expect(listed.documents).toHaveLength(100);
    expect(listed.nextCursor).not.toBeNull();
  });

  it('optimized document revise bounds reads and replays with a non-null role', async () => {
    const { store } = memoryStore();
    const ownerId = `doc-opt-owner-${randomUUID()}`;
    const otherOwnerId = `doc-opt-other-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A', 'B']);
    const document = await appliedCreate(db, store, ownerId, task.id, {
      name: 'docs/optimized-contract.md',
      role: 'contract',
      mediaType: 'text/markdown',
      content: 'contract v1',
    });
    const queries: string[] = [];
    const loggedDb = drizzle(pool!, {
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    });
    const reviseKey = `doc-opt-revise-${randomUUID()}`;
    const reviseInput = { expectedVersion: 1, content: 'contract v2' };
    const applied = await reviseKFactoryDocument(loggedDb, store, {
      ownerId,
      taskId: task.id,
      documentId: document.id,
      idempotencyKey: reviseKey,
      input: reviseInput,
    });
    expect(applied.status).toBe('applied');
    if (applied.status !== 'applied') throw new Error('Expected applied document revise');
    expect(applied.response).toMatchObject({
      id: document.id,
      taskId: task.id,
      version: 2,
      currentRevision: {
        version: 2,
        role: 'contract',
        mediaType: 'text/markdown',
      },
    });
    expect(queries.some(query => query.includes('task_revision_units'))).toBe(false);
    expect(queries.some(query => query.includes('task_revision_milestones'))).toBe(false);
    expect(queries.filter(query => query.includes('task_revisions')).length).toBeLessThanOrEqual(1);
    expect(
      queries.filter(query => query.includes('configuration_revisions')).length
    ).toBeLessThanOrEqual(1);

    expect(
      (
        await readDownloadText(
          db,
          store,
          ownerId,
          task.id,
          document.id,
          applied.response.currentRevision.id
        )
      ).text
    ).toBe('contract v2');
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: reviseKey,
        input: reviseInput,
      })
    ).toEqual({ status: 'replayed', response: applied.response });
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: reviseKey,
        input: { expectedVersion: 1, content: 'different contract v2' },
      })
    ).toEqual({ status: 'conflict' });
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId: otherOwnerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: `doc-opt-foreign-${randomUUID()}`,
        input: { expectedVersion: 2, content: 'foreign contract' },
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: randomUUID(),
        idempotencyKey: `doc-opt-missing-${randomUUID()}`,
        input: { expectedVersion: 2, content: 'missing contract' },
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: `doc-opt-stale-${randomUUID()}`,
        input: { expectedVersion: 1, content: 'stale contract' },
      })
    ).toEqual({ status: 'stale_version' });

    const roleDocument = await appliedCreate(db, store, ownerId, task.id, {
      name: 'docs/role-check.md',
      role: 'contract',
      content: 'role v1',
    });
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: roleDocument.id,
        idempotencyKey: `doc-opt-role-${randomUUID()}`,
        input: { expectedVersion: 1, content: 'role v2', role: 'unknown-role' },
      })
    ).toEqual({ status: 'invalid_request' });

    const retired = await retireKFactoryDocument(db, {
      ownerId,
      taskId: task.id,
      documentId: document.id,
      idempotencyKey: `doc-opt-retire-${randomUUID()}`,
      input: { expectedVersion: 2 },
    });
    expect(retired.status).toBe('applied');
    expect(
      await reviseKFactoryDocument(db, store, {
        ownerId,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: `doc-opt-retired-${randomUUID()}`,
        input: { expectedVersion: 3, content: 'retired contract' },
      })
    ).toEqual({ status: 'document_retired' });
    expect((await contentStates(db, ownerId)).filter(row => row.state !== 'ready')).toEqual([]);
  });

  it('optimized document revise revalidates a changed workflow pin under the lock and cleans staged content', async () => {
    const { store, objects } = memoryStore();
    const ownerId = `doc-opt-race-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, prdDrivenWorkflow, ['A']);
    const document = await appliedCreate(db, store, ownerId, task.id, {
      name: 'docs/raced-role.md',
      role: 'prd',
      content: 'original prd content',
    });
    const quickPin = await createConfigurationPin(db, store, ownerId, quickFixWorkflow);
    const hookedStore: KFactoryBlobStore = {
      ...store,
      put: async (key, text) => {
        const result = await reviseKFactoryTask(db, store, {
          ownerId,
          taskId: task.id,
          idempotencyKey: `doc-opt-race-pin-${randomUUID()}`,
          input: {
            expectedVersion: 1,
            configurationId: quickPin.configurationId,
            configurationRevisionId: quickPin.configurationRevisionId,
          },
        });
        expect(result.status).toBe('applied');
        await store.put(key, text);
      },
    };
    const raced = await reviseKFactoryDocument(db, hookedStore, {
      ownerId,
      taskId: task.id,
      documentId: document.id,
      idempotencyKey: `doc-opt-race-${randomUUID()}`,
      input: { expectedVersion: 1, content: 'staged under a changed workflow pin' },
    });
    expect(raced).toEqual({ status: 'invalid_request' });
    const unchanged = await getKFactoryDocument(db, store, ownerId, task.id, document.id);
    expect(unchanged).toMatchObject({
      version: 1,
      currentRevision: { role: 'prd', version: 1 },
      content: 'original prd content',
    });
    expect(unchanged?.revisions).toHaveLength(1);
    expect([...objects.values()]).not.toContain('staged under a changed workflow pin');
    expect((await contentStates(db, ownerId)).filter(row => row.state !== 'ready')).toEqual([]);
  });
});

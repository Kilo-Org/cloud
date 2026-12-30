import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import { createKFactoryConfiguration } from './configurations';
import type { KFactoryDatabase } from './database';
import { createKFactoryDocument, getKFactoryDocument, reviseKFactoryDocument } from './documents';
import { readKFactoryJournalPage } from './journal';
import { applyKFactoryMigrations } from './migrate';
import { contentVersions } from './schema';
import { createKFactoryTask, getKFactoryTaskSummary } from './tasks';
import {
  KFactoryMessageCursorError,
  createKFactoryMessage,
  createKFactoryMessageInputSchema,
  getKFactoryMessage,
  listKFactoryMessages,
  type CreateKFactoryMessageInput,
} from './messages';

jest.setTimeout(60_000);

function memoryStore(options: { failPutText?: string } = {}) {
  const objects = new Map<string, string>();
  let puts = 0;
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      puts += 1;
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

async function createTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  unitIds: string[] = ['A', 'B']
) {
  const configuration = await createKFactoryConfiguration(db, store, {
    ownerId,
    idempotencyKey: `kfactory-messages-config-${randomUUID()}`,
  });
  if (configuration.status !== 'applied') {
    throw new Error(`Expected applied configuration, got ${configuration.status}`);
  }
  const pin = {
    configurationId: configuration.response.id,
    configurationRevisionId: configuration.response.currentRevisionId,
  };
  const task = await createKFactoryTask(db, store, {
    ownerId,
    idempotencyKey: `kfactory-messages-task-${randomUUID()}`,
    input: {
      ...pin,
      prompt: 'Task with private messages.',
      units: unitIds.map(id => ({ id, description: `Work unit ${id}.` })),
    },
  });
  if (task.status !== 'applied') {
    throw new Error(`Expected applied task, got ${task.status}`);
  }
  return { task: task.response, pin };
}

async function appliedMessage(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  input: CreateKFactoryMessageInput,
  idempotencyKey = `kfactory-message-${randomUUID()}`
) {
  const result = await createKFactoryMessage(db, store, {
    ownerId,
    taskId,
    idempotencyKey,
    input,
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied message create, got ${result.status}`);
  }
  return result.response;
}

async function appliedDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  input: { name: string; content: string },
  idempotencyKey = `kfactory-message-document-${randomUUID()}`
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

async function appliedDocumentRevision(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  expectedVersion: number,
  content: string,
  idempotencyKey = `kfactory-message-document-revise-${randomUUID()}`
) {
  const result = await reviseKFactoryDocument(db, store, {
    ownerId,
    taskId,
    documentId,
    idempotencyKey,
    input: { expectedVersion, content },
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied document revise, got ${result.status}`);
  }
  return result.response;
}

function countingSelectDb(db: KFactoryDatabase) {
  let count = 0;
  const wrapper = {
    select: (...args: unknown[]) => {
      count += 1;
      return Reflect.apply(db.select, db, args);
    },
  } as unknown as KFactoryDatabase;
  return { db: wrapper, count: () => count };
}

async function countRows(client: pg.Client, table: string) {
  const result = await client.query<{ count: number }>(
    `select count(*)::int as count from ${table}`
  );
  return result.rows[0]?.count ?? 0;
}

async function countOwnedRows(client: pg.Client, table: string, ownerId: string) {
  const result = await client.query<{ count: number }>(
    `select count(*)::int as count from ${table} where owner_id = $1`,
    [ownerId]
  );
  return result.rows[0]?.count ?? 0;
}

async function countMessageIdempotencyRows(client: pg.Client, ownerId: string) {
  const result = await client.query<{ count: number }>(
    "select count(*)::int as count from factory.idempotency_records where owner_id = $1 and scope like 'messages.create:%'",
    [ownerId]
  );
  return result.rows[0]?.count ?? 0;
}

describe('KFactory task messages with real PostgreSQL', () => {
  const databaseName = `kfactory_messages_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory message tests require loopback PostgreSQL');
    }
    const config = {
      host: url.hostname,
      port: url.port ? Number(url.port) : 5432,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('applies the additive messages migration twice with expected schema and least-privilege grant', async () => {
    const migrations = await countRows(client!, 'factory_migrations.__drizzle_migrations');
    expect(migrations).toBe(16);

    const columns = await client!.query<{ column_name: string; data_type: string }>(
      `select column_name, data_type
       from information_schema.columns
       where table_schema = 'factory' and table_name = 'messages'
       order by ordinal_position`
    );
    expect(columns.rows.map(row => row.column_name)).toEqual([
      'id',
      'sequence',
      'owner_id',
      'task_id',
      'kind',
      'actor_kind',
      'actor_id',
      'source_unit_id',
      'target_unit_id',
      'reply_to_message_id',
      'thread_id',
      'document_id',
      'document_revision_id',
      'body_content_id',
      'version',
      'created_at',
    ]);

    const constraints = await client!.query<{ conname: string }>(
      `select conname
       from pg_constraint
       where connamespace = 'factory'::regnamespace
         and conrelid = 'factory.messages'::regclass
         and conname like 'factory_messages_%'
       order by conname`
    );
    expect(constraints.rows.map(row => row.conname)).toEqual([
      'factory_messages_actor_id',
      'factory_messages_actor_kind',
      'factory_messages_body_content_fk',
      'factory_messages_document_fk',
      'factory_messages_document_pair',
      'factory_messages_document_revision_fk',
      'factory_messages_kind',
      'factory_messages_owner',
      'factory_messages_reply_fk',
      'factory_messages_reply_kind',
      'factory_messages_sequence_unique',
      'factory_messages_source_unit',
      'factory_messages_target_unit',
      'factory_messages_task_fk',
      'factory_messages_task_identity_unique',
      'factory_messages_thread_fk',
      'factory_messages_thread_root',
      'factory_messages_version',
    ]);

    const indexes = await client!.query<{ indexname: string }>(
      `select indexname
       from pg_indexes
       where schemaname = 'factory' and tablename = 'messages'
       order by indexname`
    );
    expect(indexes.rows.map(row => row.indexname)).toEqual([
      'factory_messages_body_content_idx',
      'factory_messages_document_idx',
      'factory_messages_document_revision_idx',
      'factory_messages_owner_task_cursor_idx',
      'factory_messages_owner_task_kind_seq_idx',
      'factory_messages_sequence_unique',
      'factory_messages_task_identity_unique',
      'factory_messages_task_reply_seq_idx',
      'factory_messages_task_source_seq_idx',
      'factory_messages_task_target_seq_idx',
      'factory_messages_task_thread_seq_idx',
      'messages_pkey',
    ]);

    const docs = readFileSync(
      path.resolve(__dirname, '../../../../..', 'docs/kfactory-messages-api.md'),
      'utf8'
    );
    const block = docs.match(/```sql\n([\s\S]*?)```/);
    if (!block?.[1]) throw new Error('KFactory messages grant SQL block is missing');
    const { store: grantStore } = memoryStore();
    const grantOwnerId = `message-owner-${randomUUID()}`;
    const { task: grantTask } = await createTask(db, grantStore, grantOwnerId, ['A']);
    const grantContent = await client!.query<{ id: string }>(
      'select id from factory.content_versions where owner_id = $1 limit 1',
      [grantOwnerId]
    );
    const grantContentId = grantContent.rows[0]?.id;
    if (!grantContentId) throw new Error('Expected staged task content for grant test');
    const role = `kfactory_messages_app_test_${randomUUID().replaceAll('-', '')}`;
    const statements = block[1]
      .split(';')
      .map(statement => statement.trim())
      .filter(Boolean)
      .map(statement => statement.replaceAll('factory_app', role));
    await client!.query(`create role ${role} nologin`);
    try {
      await client!.query(`grant usage on schema factory to ${role}`);
      for (const statement of statements) await client!.query(statement);
      await client!.query(`set role ${role}`);
      try {
        await client!.query('select id from factory.messages limit 1');
        const insertResult = await client!.query(
          `insert into factory.messages
            (id, owner_id, task_id, kind, actor_kind, actor_id, thread_id, body_content_id)
           values ($1, $2, $3, 'update', 'user', $2, $1, $4)`,
          [randomUUID(), grantOwnerId, grantTask.id, grantContentId]
        );
        expect(insertResult.rowCount).toBe(1);
        const sequenceState = await client!.query<{ is_called: boolean }>(
          'select is_called from factory.messages_sequence_seq'
        );
        expect(sequenceState.rows[0]?.is_called).toBe(true);
        await expect(client!.query('update factory.messages set kind = kind')).rejects.toThrow(
          /permission denied/
        );
        await expect(client!.query('delete from factory.messages')).rejects.toThrow(
          /permission denied/
        );
        await expect(client!.query('truncate factory.messages')).rejects.toThrow(
          /permission denied/
        );
      } finally {
        await client!.query('reset role');
      }
    } finally {
      await client!.query('reset role').catch(() => undefined);
      await client!.query(`drop owned by ${role}`).catch(() => undefined);
      await client!.query(`drop role ${role}`);
    }
  });

  it('exchanges task-wide and targeted messages, links document revisions and pages without duplicates', async () => {
    const { store } = memoryStore();
    const ownerId = `message-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, ['A', 'B']);

    const document = await appliedDocument(db, store, ownerId, task.id, {
      name: 'notes/prd.md',
      content: '# PRD\n\nPrivate revision one.\n',
    });
    const revised = await appliedDocumentRevision(
      db,
      store,
      ownerId,
      task.id,
      document.id,
      1,
      '# PRD\n\nPrivate revision two.\n'
    );
    const oldRevisionId = document.currentRevision.id;
    const newRevisionId = revised.currentRevision.id;

    const taskBefore = await getKFactoryTaskSummary(db, ownerId, task.id);
    const documentBefore = await getKFactoryDocument(db, store, ownerId, task.id, document.id);

    const update = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'update',
      body: 'PRIVATE_MESSAGE_UPDATE Task-wide progress.',
    });
    expect(update).toMatchObject({
      taskId: task.id,
      kind: 'update',
      actor: { kind: 'user', userId: ownerId },
      sourceUnitId: null,
      targetUnitId: null,
      replyToMessageId: null,
      threadId: update.id,
      documentId: null,
      documentRevisionId: null,
      version: 1,
    });
    expect('body' in update).toBe(false);

    const question = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'question',
      body: 'PRIVATE_MESSAGE_QUESTION Which exact revision is authoritative?',
      sourceUnitId: 'A',
      targetUnitId: 'B',
      documentRevisionId: oldRevisionId,
    });
    expect(question).toMatchObject({
      kind: 'question',
      sourceUnitId: 'A',
      targetUnitId: 'B',
      documentId: document.id,
      documentRevisionId: oldRevisionId,
      threadId: question.id,
    });

    const reply = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'reply',
      body: 'PRIVATE_MESSAGE_REPLY Revision one still applies.',
      replyToMessageId: question.id,
      sourceUnitId: 'B',
      targetUnitId: 'A',
      documentRevisionId: newRevisionId,
    });
    expect(reply).toMatchObject({
      kind: 'reply',
      replyToMessageId: question.id,
      threadId: question.id,
      sourceUnitId: 'B',
      targetUnitId: 'A',
      documentId: document.id,
      documentRevisionId: newRevisionId,
    });

    const followUp = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'reply',
      body: 'PRIVATE_MESSAGE_REPLY_FOLLOW_UP Acknowledged.',
      replyToMessageId: reply.id,
      sourceUnitId: 'A',
      targetUnitId: 'B',
    });
    expect(followUp).toMatchObject({
      replyToMessageId: reply.id,
      threadId: question.id,
    });

    const blocker = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'blocker',
      body: 'PRIVATE_MESSAGE_BLOCKER Waiting on access.',
      sourceUnitId: 'B',
    });
    expect(blocker).toMatchObject({ kind: 'blocker', sourceUnitId: 'B', targetUnitId: null });

    const resultMessage = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'result',
      body: 'PRIVATE_MESSAGE_RESULT Success accepted output hold released work authorized.',
      sourceUnitId: 'A',
      targetUnitId: 'A',
    });
    expect(resultMessage).toMatchObject({ kind: 'result', sourceUnitId: 'A', targetUnitId: 'A' });

    const openQuestion = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'question',
      body: 'PRIVATE_MESSAGE_OPEN_QUESTION Anyone still blocked?',
      sourceUnitId: 'A',
      targetUnitId: 'B',
    });

    const taskAfter = await getKFactoryTaskSummary(db, ownerId, task.id);
    const documentAfter = await getKFactoryDocument(db, store, ownerId, task.id, document.id);
    expect(taskAfter).toEqual(taskBefore);
    expect(documentAfter).toEqual(documentBefore);

    const readQuestion = await getKFactoryMessage(db, store, ownerId, task.id, question.id);
    expect(readQuestion).toEqual({
      ...question,
      body: 'PRIVATE_MESSAGE_QUESTION Which exact revision is authoritative?',
    });
    const readResult = await getKFactoryMessage(db, store, ownerId, task.id, resultMessage.id);
    expect(readResult?.body).toBe(
      'PRIVATE_MESSAGE_RESULT Success accepted output hold released work authorized.'
    );
    expect(readQuestion?.documentId).toBe(document.id);
    expect(readQuestion?.documentRevisionId).toBe(oldRevisionId);

    const createdIds = [
      update.id,
      question.id,
      reply.id,
      followUp.id,
      blocker.id,
      resultMessage.id,
      openQuestion.id,
    ];
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const page = await listKFactoryMessages(db, ownerId, task.id, {
        limit: 2,
        ...(cursor !== null ? { cursor } : {}),
      });
      if (page.status !== 'ok') throw new Error(`Expected ok list, got ${page.status}`);
      expect(page.messages.every(message => !('body' in message))).toBe(true);
      collected.push(...page.messages.map(message => message.id));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(collected).toEqual(createdIds);

    const targetB = await listKFactoryMessages(db, ownerId, task.id, { targetUnitId: 'B' });
    if (targetB.status !== 'ok') throw new Error('Expected targeted list');
    expect(targetB.messages.map(message => message.id)).toEqual([
      question.id,
      followUp.id,
      openQuestion.id,
    ]);

    const sourceA = await listKFactoryMessages(db, ownerId, task.id, { sourceUnitId: 'A' });
    if (sourceA.status !== 'ok') throw new Error('Expected source list');
    expect(sourceA.messages.map(message => message.id)).toEqual([
      question.id,
      followUp.id,
      resultMessage.id,
      openQuestion.id,
    ]);

    const thread = await listKFactoryMessages(db, ownerId, task.id, { threadId: question.id });
    if (thread.status !== 'ok') throw new Error('Expected thread list');
    expect(thread.messages.map(message => message.id)).toEqual([
      question.id,
      reply.id,
      followUp.id,
    ]);

    const directReplies = await listKFactoryMessages(db, ownerId, task.id, {
      replyToMessageId: question.id,
    });
    if (directReplies.status !== 'ok') throw new Error('Expected reply filter list');
    expect(directReplies.messages.map(message => message.id)).toEqual([reply.id]);

    const questions = await listKFactoryMessages(db, ownerId, task.id, { kind: 'question' });
    if (questions.status !== 'ok') throw new Error('Expected kind filter list');
    expect(questions.messages.map(message => message.id)).toEqual([question.id, openQuestion.id]);

    const openQuestions = await listKFactoryMessages(db, ownerId, task.id, {
      openQuestions: true,
    });
    if (openQuestions.status !== 'ok') throw new Error('Expected open questions list');
    expect(openQuestions.messages.map(message => message.id)).toEqual([openQuestion.id]);

    const allQuestions = await listKFactoryMessages(db, ownerId, task.id, {
      openQuestions: false,
    });
    if (allQuestions.status !== 'ok') throw new Error('Expected all messages list');
    expect(allQuestions.messages.map(message => message.id)).toEqual(createdIds);

    const threadPageOne = await listKFactoryMessages(db, ownerId, task.id, {
      threadId: question.id,
      limit: 1,
    });
    if (threadPageOne.status !== 'ok') throw new Error('Expected first thread page');
    expect(threadPageOne.messages.map(message => message.id)).toEqual([question.id]);
    expect(threadPageOne.nextCursor).toBe(question.id);
    const threadPageTwo = await listKFactoryMessages(db, ownerId, task.id, {
      threadId: question.id,
      limit: 1,
      cursor: threadPageOne.nextCursor,
    });
    if (threadPageTwo.status !== 'ok') throw new Error('Expected second thread page');
    expect(threadPageTwo.messages.map(message => message.id)).toEqual([reply.id]);
    const threadPageThree = await listKFactoryMessages(db, ownerId, task.id, {
      threadId: question.id,
      limit: 1,
      cursor: threadPageTwo.nextCursor,
    });
    if (threadPageThree.status !== 'ok') throw new Error('Expected third thread page');
    expect(threadPageThree.messages.map(message => message.id)).toEqual([followUp.id]);
    expect(threadPageThree.nextCursor).toBeNull();

    const journal = await readKFactoryJournalPage(db, { ownerId, taskId: task.id, limit: 100 });
    const messageEntries = journal.entries.filter(entry => entry.target.startsWith('message:'));
    expect(messageEntries).toHaveLength(createdIds.length);
    for (const entry of messageEntries) {
      expect(entry).toMatchObject({
        action: 'create_message',
        outcome: 'accepted',
        taskId: task.id,
        version: 1,
        actor: { kind: 'user', userId: ownerId },
      });
    }
    const questionEntry = messageEntries.find(entry => entry.target === `message:${question.id}`);
    expect(questionEntry).toMatchObject({
      documentId: document.id,
      documentRevisionId: oldRevisionId,
    });
    expect(JSON.stringify(journal)).not.toContain('PRIVATE_MESSAGE_');

    const messageRows = await client!.query(
      'select row_to_json(messages)::text as row from factory.messages messages'
    );
    expect(messageRows.rows.map(row => row.row).join('\n')).not.toContain('PRIVATE_MESSAGE_');
    const idempotencyRows = await client!.query(
      'select response::text as response from factory.idempotency_records'
    );
    expect(idempotencyRows.rows.map(row => row.response).join('\n')).not.toContain(
      'PRIVATE_MESSAGE_'
    );
    const contentKeys = await client!.query('select object_key from factory.content_versions');
    expect(contentKeys.rows.map(row => row.object_key).join('\n')).not.toContain(
      'PRIVATE_MESSAGE_'
    );
    expect(JSON.stringify(openQuestions.messages)).not.toContain('PRIVATE_MESSAGE_');

    const unfilteredCount = countingSelectDb(db);
    const unfilteredRead = await listKFactoryMessages(unfilteredCount.db, ownerId, task.id, {
      limit: 2,
    });
    expect(unfilteredRead.status).toBe('ok');
    expect(unfilteredCount.count()).toBe(2);

    const targetCount = countingSelectDb(db);
    const targetedRead = await listKFactoryMessages(targetCount.db, ownerId, task.id, {
      targetUnitId: 'B',
    });
    expect(targetedRead.status).toBe('ok');
    expect(targetCount.count()).toBe(3);

    const threadCount = countingSelectDb(db);
    const threadRead = await listKFactoryMessages(threadCount.db, ownerId, task.id, {
      threadId: question.id,
      replyToMessageId: question.id,
    });
    expect(threadRead.status).toBe('ok');
    expect(threadCount.count()).toBe(4);

    const cursorCount = countingSelectDb(db);
    const cursorRead = await listKFactoryMessages(cursorCount.db, ownerId, task.id, {
      cursor: question.id,
      limit: 2,
    });
    expect(cursorRead.status).toBe('ok');
    expect(cursorCount.count()).toBe(3);

    const journalCountBeforeReads = await countRows(client!, 'factory.journal');
    const idempotencyCountBeforeReads = await countRows(client!, 'factory.idempotency_records');
    const contentCountBeforeReads = await countRows(client!, 'factory.content_versions');
    const messageCountBeforeReads = await countRows(client!, 'factory.messages');
    await listKFactoryMessages(db, ownerId, task.id, { limit: 2 });
    await getKFactoryMessage(db, store, ownerId, task.id, update.id);
    await getKFactoryMessage(db, store, ownerId, task.id, question.id);
    expect(await countRows(client!, 'factory.journal')).toBe(journalCountBeforeReads);
    expect(await countRows(client!, 'factory.idempotency_records')).toBe(
      idempotencyCountBeforeReads
    );
    expect(await countRows(client!, 'factory.content_versions')).toBe(contentCountBeforeReads);
    expect(await countRows(client!, 'factory.messages')).toBe(messageCountBeforeReads);

    const contentIdRow = await client!.query<{ body_content_id: string }>(
      'select body_content_id from factory.messages where id = $1',
      [question.id]
    );
    const bodyContentId = contentIdRow.rows[0]?.body_content_id;
    const otherTask = await createTask(db, store, ownerId, ['C']);
    const forgedMessageId = randomUUID();
    await expect(
      client!.query(
        `insert into factory.messages
          (id, owner_id, task_id, kind, actor_kind, actor_id, reply_to_message_id, thread_id, body_content_id)
         values ($1, $2, $3, 'reply', 'user', $2, $4, $4, $5)`,
        [forgedMessageId, ownerId, otherTask.task.id, question.id, bodyContentId]
      )
    ).rejects.toThrow(/foreign key|violates/);
    const forgedDocumentMessageId = randomUUID();
    await expect(
      client!.query(
        `insert into factory.messages
          (id, owner_id, task_id, kind, actor_kind, actor_id, thread_id, document_id, document_revision_id, body_content_id)
         values ($1, $2, $3, 'update', 'user', $2, $1, $4, $5, $6)`,
        [
          forgedDocumentMessageId,
          ownerId,
          otherTask.task.id,
          document.id,
          oldRevisionId,
          bodyContentId,
        ]
      )
    ).rejects.toThrow(/foreign key|violates/);
  });

  it('rejects stale, cross-task and foreign references, cursors and forged identities', async () => {
    const { store } = memoryStore();
    const ownerId = `message-owner-${randomUUID()}`;
    const otherOwnerId = `message-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, ['A', 'B']);
    const { task: otherTask } = await createTask(db, store, ownerId, ['C']);
    const { task: foreignTask } = await createTask(db, store, otherOwnerId, ['ZZ']);

    const otherTaskMessage = await appliedMessage(db, store, ownerId, otherTask.id, {
      kind: 'update',
      body: 'Other task update.',
    });
    const foreignTaskMessage = await appliedMessage(db, store, otherOwnerId, foreignTask.id, {
      kind: 'update',
      body: 'Foreign task update.',
    });
    const otherTaskDocument = await appliedDocument(db, store, ownerId, otherTask.id, {
      name: 'other.md',
      content: 'Other task document.',
    });

    const question = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'question',
      body: 'Question in primary task.',
      sourceUnitId: 'A',
      targetUnitId: 'B',
    });
    const reply = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'reply',
      body: 'Reply in primary task.',
      replyToMessageId: question.id,
      sourceUnitId: 'B',
      targetUnitId: 'A',
    });
    const update = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'update',
      body: 'Update in primary task.',
    });
    void reply;

    const createResult = (input: Record<string, unknown>, owner = ownerId, taskIdValue = task.id) =>
      createKFactoryMessage(db, store, {
        ownerId: owner,
        taskId: taskIdValue,
        idempotencyKey: `kfactory-reject-${randomUUID()}`,
        input: createKFactoryMessageInputSchema.parse(input),
      });

    await expect(
      createResult({
        kind: 'reply',
        body: 'Cross-task reply.',
        replyToMessageId: otherTaskMessage.id,
      })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({
        kind: 'reply',
        body: 'Foreign reply.',
        replyToMessageId: foreignTaskMessage.id,
      })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({
        kind: 'reply',
        body: 'Missing reply.',
        replyToMessageId: randomUUID(),
      })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({ kind: 'update', body: 'Unknown source unit.', sourceUnitId: 'C' })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({ kind: 'update', body: 'Unknown target unit.', targetUnitId: 'C' })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({
        kind: 'update',
        body: 'Cross-task document revision.',
        documentRevisionId: otherTaskDocument.currentRevision.id,
      })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({
        kind: 'update',
        body: 'Missing document revision.',
        documentRevisionId: randomUUID(),
      })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      createResult({ kind: 'update', body: 'Foreign owner write.' }, otherOwnerId)
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      createResult({ kind: 'update', body: 'Unknown task write.' }, ownerId, randomUUID())
    ).resolves.toEqual({ status: 'not_found' });

    await expect(listKFactoryMessages(db, otherOwnerId, task.id)).resolves.toEqual({
      status: 'not_found',
    });
    await expect(
      getKFactoryMessage(db, store, otherOwnerId, task.id, question.id)
    ).resolves.toBeNull();
    await expect(
      listKFactoryMessages(db, otherOwnerId, task.id, { kind: 'question' })
    ).resolves.toEqual({ status: 'not_found' });

    await expect(
      listKFactoryMessages(db, ownerId, task.id, { targetUnitId: 'C' })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { threadId: otherTaskMessage.id })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { threadId: question.id })
    ).resolves.toMatchObject({ status: 'ok' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { replyToMessageId: otherTaskMessage.id })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { threadId: randomUUID() })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { replyToMessageId: randomUUID() })
    ).resolves.toEqual({ status: 'not_found' });

    await expect(listKFactoryMessages(db, ownerId, task.id, { limit: 0 })).resolves.toEqual({
      status: 'invalid_request',
    });
    await expect(listKFactoryMessages(db, ownerId, task.id, { limit: 101 })).resolves.toEqual({
      status: 'invalid_request',
    });
    await expect(listKFactoryMessages(db, ownerId, task.id, { limit: 1.5 })).resolves.toEqual({
      status: 'invalid_request',
    });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { kind: 'chat' as never })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { threadId: 'not-a-uuid' })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { replyToMessageId: 'not-a-uuid' })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { sourceUnitId: 'bad!' })
    ).resolves.toEqual({ status: 'invalid_request' });
    await expect(
      listKFactoryMessages(db, ownerId, task.id, { openQuestions: 'yes' as never })
    ).resolves.toEqual({ status: 'invalid_request' });

    const expectCursorError = (input: Parameters<typeof listKFactoryMessages>[3]) =>
      expect(listKFactoryMessages(db, ownerId, task.id, input)).rejects.toBeInstanceOf(
        KFactoryMessageCursorError
      );
    await expectCursorError({ cursor: 'not-a-uuid' });
    await expectCursorError({ cursor: otherTaskMessage.id });
    await expectCursorError({ cursor: foreignTaskMessage.id });
    await expectCursorError({ cursor: update.id, kind: 'question' });
    await expectCursorError({ cursor: update.id, threadId: question.id });
    await expectCursorError({ cursor: update.id, targetUnitId: 'B' });
    await expectCursorError({ cursor: question.id, openQuestions: true });

    const replyToReply = await appliedMessage(db, store, ownerId, task.id, {
      kind: 'reply',
      body: 'Nested reply.',
      replyToMessageId: reply.id,
    });
    expect(replyToReply.threadId).toBe(question.id);

    for (const forged of [
      { actor: { kind: 'user', userId: otherOwnerId } },
      { ownerId: otherOwnerId },
      { userId: otherOwnerId },
      { accepted: true },
      { state: 'done' },
      { hold: 'released' },
      { authorize: true },
    ]) {
      expect(
        createKFactoryMessageInputSchema.safeParse({
          kind: 'update',
          body: 'Forged payload.',
          ...forged,
        }).success
      ).toBe(false);
    }
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'reply',
        body: 'Reply without parent.',
      }).success
    ).toBe(false);
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'update',
        body: 'Non-reply with parent.',
        replyToMessageId: question.id,
      }).success
    ).toBe(false);
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'update',
        body: 'NUL\u0000body',
      }).success
    ).toBe(false);
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'update',
        body: 'x'.repeat(100_001),
      }).success
    ).toBe(false);
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'update',
        body: '😀'.repeat(100_000),
      }).success
    ).toBe(true);
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'update',
        body: '😀'.repeat(100_001),
      }).success
    ).toBe(false);
    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'reply',
        body: 'Valid reply.',
        replyToMessageId: question.id,
      }).success
    ).toBe(true);
  });

  it('replays and deduplicates idempotency keys, rejects conflicts and cleans failed uploads', async () => {
    const failText = 'Message whose upload fails.';
    const failedUploadKeys: string[] = [];
    const base = memoryStore();
    const objects = base.objects;
    const store: KFactoryBlobStore = {
      ...base.store,
      put: async (key, text) => {
        if (text === failText) {
          failedUploadKeys.push(key);
          objects.set(key, text);
          throw new Error('Blob write confirmation failed');
        }
        await base.store.put(key, text);
      },
    };
    const ownerId = `message-owner-${randomUUID()}`;
    const { task } = await createTask(db, store, ownerId, ['A']);
    const contentBeforeMessages = await countOwnedRows(
      client!,
      'factory.content_versions',
      ownerId
    );

    const replayBody = {
      kind: 'update' as const,
      body: 'Idempotent message body.',
    };
    const first = await createKFactoryMessage(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: 'message-replay-key',
      input: replayBody,
    });
    if (first.status !== 'applied') throw new Error('Expected applied first message');
    const second = await createKFactoryMessage(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: 'message-replay-key',
      input: replayBody,
    });
    expect(second).toEqual({
      status: 'replayed',
      response: first.response,
    });
    const conflict = await createKFactoryMessage(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: 'message-replay-key',
      input: { kind: 'update', body: 'Changed idempotent body.' },
    });
    expect(conflict).toEqual({ status: 'conflict' });
    expect(await countOwnedRows(client!, 'factory.messages', ownerId)).toBe(1);
    const replayJournal = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    expect(replayJournal.entries.filter(entry => entry.target.startsWith('message:'))).toHaveLength(
      1
    );
    expect(await countMessageIdempotencyRows(client!, ownerId)).toBe(1);
    expect(await countOwnedRows(client!, 'factory.content_versions', ownerId)).toBe(
      contentBeforeMessages + 1
    );

    const concurrentBody = {
      kind: 'question' as const,
      body: 'Concurrent idempotent question.',
      targetUnitId: 'A',
    };
    const results = await Promise.all([
      createKFactoryMessage(db, store, {
        ownerId,
        taskId: task.id,
        idempotencyKey: 'message-concurrent-key',
        input: concurrentBody,
      }),
      createKFactoryMessage(db, store, {
        ownerId,
        taskId: task.id,
        idempotencyKey: 'message-concurrent-key',
        input: concurrentBody,
      }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
    const responses = results.map(result =>
      result.status === 'applied' || result.status === 'replayed' ? result.response : null
    );
    expect(responses[0]?.id).toBe(responses[1]?.id);
    expect(await countOwnedRows(client!, 'factory.messages', ownerId)).toBe(2);
    expect(await countMessageIdempotencyRows(client!, ownerId)).toBe(2);
    const concurrentJournal = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    expect(
      concurrentJournal.entries.filter(entry => entry.target.startsWith('message:'))
    ).toHaveLength(2);
    const concurrentContents = await client!.query<{ state: string }>(
      'select state from factory.content_versions where owner_id = $1 order by created_at',
      [ownerId]
    );
    expect(concurrentContents.rows).toHaveLength(contentBeforeMessages + 2);
    expect(concurrentContents.rows.every(row => row.state === 'ready')).toBe(true);

    await expect(
      createKFactoryMessage(db, store, {
        ownerId,
        taskId: task.id,
        idempotencyKey: 'message-failing-upload',
        input: { kind: 'update', body: failText },
      })
    ).rejects.toThrow('Blob write confirmation failed');
    expect(failedUploadKeys).toHaveLength(1);
    expect(objects.has(failedUploadKeys[0]!)).toBe(false);
    expect([...objects.values()]).not.toContain(failText);
    expect(await countOwnedRows(client!, 'factory.messages', ownerId)).toBe(2);
    const contentsAfterFailure = await client!.query<{ state: string }>(
      'select state from factory.content_versions where owner_id = $1 order by created_at',
      [ownerId]
    );
    expect(contentsAfterFailure.rows).toHaveLength(contentBeforeMessages + 2);
    expect(contentsAfterFailure.rows.every(row => row.state === 'ready')).toBe(true);
    const failedJournal = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    expect(failedJournal.entries.filter(entry => entry.target.startsWith('message:'))).toHaveLength(
      2
    );

    const pendingCount = await client!.query<{ count: number }>(
      "select count(*)::int as count from factory.content_versions where owner_id = $1 and state <> 'ready'",
      [ownerId]
    );
    expect(pendingCount.rows[0]?.count).toBe(0);
    const ownedContent = await db
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(ownedContent).toHaveLength(contentBeforeMessages + 2);
  });
});

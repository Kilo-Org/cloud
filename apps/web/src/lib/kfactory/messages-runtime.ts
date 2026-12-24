import 'server-only';

import { attachDatabasePool } from '@vercel/functions';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  factoryBlobStore,
  factoryEnabled,
  openFactoryDatabase,
  type FactoryDatabase,
} from './factory-adapter';
import {
  createKFactoryMessage,
  getKFactoryMessage,
  listKFactoryMessages,
  type CreateKFactoryMessageInput,
  type ListKFactoryMessagesInput,
} from './messages';

type KFactoryDatabasePool = ReturnType<typeof openFactoryDatabase> & {
  connectionString: string;
  activeOperations: number;
};

let database: KFactoryDatabasePool | undefined;

function closeRetiredPool(retired: KFactoryDatabasePool) {
  if (retired === database || retired.activeOperations > 0) return;
  void retired.pool
    .end()
    .catch(() => console.warn('Could not close retired KFactory database pool'));
}

async function withKFactoryDatabase<T>(operation: (db: FactoryDatabase) => Promise<T>): Promise<T> {
  if (!factoryEnabled()) throw new Error('KFactory is disabled');
  const connectionString = await readServerSecret('FACTORY_DATABASE_URL');
  if (database?.connectionString !== connectionString) {
    const previous = database;
    const { db, pool } = openFactoryDatabase(connectionString);
    if (process.env.VERCEL === '1') attachDatabasePool(pool);
    database = { db, pool, connectionString, activeOperations: 0 };
    if (previous) closeRetiredPool(previous);
  }

  const current = database;
  current.activeOperations++;
  try {
    return await operation(current.db);
  } finally {
    current.activeOperations--;
    closeRetiredPool(current);
  }
}

export function listKFactoryMessagesForOwner(
  ownerId: string,
  taskId: string,
  input: ListKFactoryMessagesInput
) {
  return withKFactoryDatabase(db => listKFactoryMessages(db, ownerId, taskId, input));
}

export function getKFactoryMessageForOwner(ownerId: string, taskId: string, messageId: string) {
  return withKFactoryDatabase(async db =>
    getKFactoryMessage(db, await factoryBlobStore(), ownerId, taskId, messageId)
  );
}

export function createKFactoryMessageForOwner(
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
  input: CreateKFactoryMessageInput
) {
  return withKFactoryDatabase(async db =>
    createKFactoryMessage(db, await factoryBlobStore(), {
      ownerId,
      taskId,
      idempotencyKey,
      input,
    })
  );
}

import { z } from 'zod';

import {
  booleanColumn,
  booleanValue,
  readRow,
  readRows,
  requireAccountId,
  type SqlValue,
  type SshDatabase,
  updateRow,
} from './database';
import { getHost } from './hosts';
import { newId } from './id';

const COLUMNS = `
  id, label, command, append_newline as appendNewline, host_id as hostId,
  sort_order as sortOrder, created_at as createdAt, updated_at as updatedAt
`;

const snippetRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  command: z.string(),
  appendNewline: booleanColumn,
  hostId: z.string().nullable(),
  sortOrder: z.number().int(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type SshSnippet = z.infer<typeof snippetRowSchema>;

const snippetFields = {
  label: z.string().min(1),
  command: z.string().min(1),
  hostId: z.string().nullable(),
  sortOrder: z.number().int(),
};

export const snippetInputSchema = z.object({
  ...snippetFields,
  appendNewline: z.boolean().default(true),
  hostId: snippetFields.hostId.default(null),
  sortOrder: snippetFields.sortOrder.default(0),
});

export type SshSnippetInput = z.input<typeof snippetInputSchema>;

export function listSnippets(db: SshDatabase): SshSnippet[] {
  const accountId = requireAccountId(db);
  return readRows({
    db,
    source: `select ${COLUMNS} from ssh_snippets
      where account_id = ? order by sort_order, label`,
    params: [accountId],
    schema: snippetRowSchema,
  });
}

export function getSnippet(db: SshDatabase, id: string): SshSnippet | null {
  const accountId = requireAccountId(db);
  return readRow({
    db,
    source: `select ${COLUMNS} from ssh_snippets where id = ? and account_id = ?`,
    params: [id, accountId],
    schema: snippetRowSchema,
  });
}

function assertHostInAccount(db: SshDatabase, hostId: string | null): void {
  if (hostId !== null && getHost(db, hostId) === null) {
    throw new Error(`ssh_snippets: host ${hostId} is not stored for this account`);
  }
}

export function createSnippet(
  db: SshDatabase,
  input: SshSnippetInput,
  at: number = Date.now()
): SshSnippet {
  const accountId = requireAccountId(db);
  const snippet = snippetInputSchema.parse(input);
  assertHostInAccount(db, snippet.hostId);
  const id = newId();
  db.runSync(
    `insert into ssh_snippets (id, account_id, label, command, append_newline, host_id, sort_order,
       created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      accountId,
      snippet.label,
      snippet.command,
      Number(snippet.appendNewline),
      snippet.hostId,
      snippet.sortOrder,
      at,
      at,
    ]
  );
  const created = getSnippet(db, id);
  if (!created) {
    throw new Error(`ssh_snippets: row ${id} is missing after its own insert`);
  }
  return created;
}

const snippetPatchSchema = snippetInputSchema.omit({ sortOrder: true }).partial();

type SshSnippetPatch = z.input<typeof snippetPatchSchema>;

export function updateSnippet(
  db: SshDatabase,
  id: string,
  patch: SshSnippetPatch
): SshSnippet | null {
  requireAccountId(db);
  const snippet = snippetPatchSchema.parse(patch);
  if (snippet.hostId !== undefined) {
    assertHostInAccount(db, snippet.hostId);
  }
  updateRow({
    db,
    table: 'ssh_snippets',
    id,
    updates: {
      label: snippet.label,
      command: snippet.command,
      append_newline: booleanValue(snippet.appendNewline),
      host_id: snippet.hostId,
      updated_at: Date.now(),
    },
  });
  return getSnippet(db, id);
}

export function deleteSnippet(db: SshDatabase, id: string): void {
  const accountId = requireAccountId(db);
  db.runSync('delete from ssh_snippets where id = ? and account_id = ?', [id, accountId]);
}

/** SQLite binds at most 999 parameters per statement. */
const MAX_BOUND_PARAMETERS = 999;

/**
 * Writes the list's order into `sort_order`, as one transaction.
 *
 * The caller hands every stored snippet back in its new order, so the write is
 * a whole-list statement rather than a swap: a swap between two rows leaves the
 * old order wherever the list was renumbered, and a partial order would tie two
 * rows at one position. A list that does not name exactly the stored snippets is
 * refused before anything is written.
 */
export function reorderSnippets(db: SshDatabase, orderedIds: readonly string[]): void {
  const accountId = requireAccountId(db);
  const storedIds = new Set(
    db
      .getAllSync<{ id: string }>('select id from ssh_snippets where account_id = ?', [accountId])
      .map(snippet => snippet.id)
  );
  const seen = new Set<string>();
  for (const id of orderedIds) {
    if (!storedIds.has(id) || seen.has(id)) {
      throw new Error(`ssh_snippets: ${id} is not one snippet of this list`);
    }
    seen.add(id);
  }
  if (seen.size !== storedIds.size) {
    throw new Error('ssh_snippets: the new order must name every snippet');
  }
  // Each row binds its id and order twice in the CASE plus once in the IN list.
  const chunkSize = Math.max(1, Math.floor((MAX_BOUND_PARAMETERS - 1) / 3));
  db.withTransactionSync(() => {
    for (let offset = 0; offset < orderedIds.length; offset += chunkSize) {
      const chunk = orderedIds.slice(offset, offset + chunkSize);
      const cases = chunk.map(() => 'when ? then ?').join(' ');
      const placeholders = chunk.map(() => '?').join(', ');
      const params: SqlValue[] = [];
      for (const [index, id] of chunk.entries()) {
        params.push(id, offset + index);
      }
      params.push(accountId);
      for (const id of chunk) {
        params.push(id);
      }
      db.runSync(
        `update ssh_snippets
         set sort_order = case id ${cases} else sort_order end
         where account_id = ? and id in (${placeholders})`,
        params
      );
    }
  });
}

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

export type TestDbSelectInfo = {
  table: unknown;
  selection: unknown;
  forStrength: string | undefined;
  where: unknown;
  params: unknown[];
  orderBy: unknown[];
  limit: unknown;
  leftJoinTables: unknown[];
  selectCount: number;
  inTransaction: boolean;
};

export type TestDbInsertInfo = {
  table: unknown;
  rows: unknown;
  inTransaction: boolean;
};

export type TestDbUpdateInfo = {
  table: unknown;
  values: Record<string, unknown>;
  where: unknown;
  params: unknown[];
  returningSelection: unknown;
  returning: boolean;
  inTransaction: boolean;
};

export type TestDbDeleteInfo = {
  table: unknown;
  where: unknown;
  params: unknown[];
  inTransaction: boolean;
};

export type TestDbStatement =
  | {
      kind: 'select';
      table: unknown;
      selection: unknown;
      forStrength: string | undefined;
      where: unknown;
      params: unknown[];
      orderBy: unknown[];
      limit: unknown;
      leftJoinTables: unknown[];
      inTransaction: boolean;
    }
  | { kind: 'insert'; table: unknown; rows: unknown; inTransaction: boolean }
  | {
      kind: 'update';
      table: unknown;
      values: Record<string, unknown>;
      where: unknown;
      params: unknown[];
      returning: boolean;
      inTransaction: boolean;
    }
  | {
      kind: 'delete';
      table: unknown;
      where: unknown;
      params: unknown[];
      inTransaction: boolean;
    }
  | { kind: 'transaction'; options: unknown };

export type TestDbConfig = {
  select?: (info: TestDbSelectInfo) => unknown[] | Promise<unknown[]>;
  insert?: (info: TestDbInsertInfo) => unknown;
  update?: (info: TestDbUpdateInfo) => unknown;
  delete?: (info: TestDbDeleteInfo) => unknown;
  parseWhere?: boolean;
  recordTransactionStatement?: boolean;
  defaultDeleteResult?: unknown;
  transaction?: (input: {
    body: (tx: unknown) => unknown;
    options: unknown;
    txDb: unknown;
  }) => unknown;
};

export function createTestDatabase<TDb = unknown>(config: TestDbConfig = {}) {
  const statements: TestDbStatement[] = [];
  const events: string[] = [];
  const dialect = new PgDialect();
  let selectCount = 0;

  const parseCondition = (condition: unknown) => {
    if (condition === undefined) return { parsed: undefined, params: [] as unknown[] };
    const query = dialect.sqlToQuery(condition as SQL);
    return {
      parsed: { sql: query.sql, params: query.params },
      params: query.params,
    };
  };

  class SelectQuery {
    private table: unknown = undefined;
    private forStrength: string | undefined = undefined;
    private whereClause: unknown = undefined;
    private orderByClauses: unknown[] = [];
    private limitValue: unknown = undefined;
    private leftJoinTables: unknown[] = [];
    private result: Promise<unknown[]> | undefined;
    constructor(
      private selection: unknown,
      private inTransaction: boolean
    ) {}

    from(table: unknown) {
      this.table = table;
      return this;
    }
    leftJoin(table?: unknown) {
      if (table !== undefined) this.leftJoinTables.push(table);
      return this;
    }
    leftJoinLateral() {
      return this;
    }
    innerJoin() {
      return this;
    }
    as() {
      return { plainVarCount: 'plainVarCount', secretCount: 'secretCount' };
    }
    where(condition?: unknown) {
      this.whereClause = condition;
      return this;
    }
    orderBy(...clauses: unknown[]) {
      this.orderByClauses = clauses;
      return this;
    }
    limit(value: unknown) {
      this.limitValue = value;
      return this;
    }
    offset() {
      return this;
    }
    groupBy() {
      return this;
    }
    for(strength: string) {
      this.forStrength = strength;
      return this;
    }
    private run(): Promise<unknown[]> {
      this.result ??= (async () => {
        const { parsed, params } = parseCondition(this.whereClause);
        const currentSelectCount = ++selectCount;
        const info = {
          table: this.table,
          selection: this.selection,
          forStrength: this.forStrength,
          where: this.whereClause,
          params,
          orderBy: this.orderByClauses,
          limit: this.limitValue,
          leftJoinTables: this.leftJoinTables,
          selectCount: currentSelectCount,
          inTransaction: this.inTransaction,
        };
        statements.push({
          kind: 'select',
          table: this.table,
          selection: this.selection,
          forStrength: this.forStrength,
          where: config.parseWhere ? parsed : this.whereClause,
          params,
          orderBy: this.orderByClauses,
          limit: this.limitValue,
          leftJoinTables: this.leftJoinTables,
          inTransaction: this.inTransaction,
        });
        if (this.forStrength) events.push(`lock:${this.forStrength}`);
        return config.select ? await config.select(info) : [];
      })();
      return this.result;
    }
    then<TResult1 = unknown[], TResult2 = never>(
      onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class InsertQuery {
    private rows: unknown = undefined;
    private result: Promise<unknown> | undefined;
    constructor(
      private table: unknown,
      private inTransaction: boolean
    ) {}

    values(rows: unknown) {
      this.rows = rows;
      return this;
    }
    returning() {
      return this;
    }
    onConflictDoUpdate() {
      return this;
    }
    private run(): Promise<unknown> {
      this.result ??= (async () => {
        statements.push({
          kind: 'insert',
          table: this.table,
          rows: this.rows,
          inTransaction: this.inTransaction,
        });
        events.push('insert');
        const info = { table: this.table, rows: this.rows, inTransaction: this.inTransaction };
        return config.insert ? await config.insert(info) : undefined;
      })();
      return this.result;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class UpdateQuery {
    private values: Record<string, unknown> = {};
    private condition: unknown = undefined;
    private returningFlag = false;
    private returningSelection: unknown = undefined;
    private result: Promise<unknown> | undefined;
    constructor(
      private table: unknown,
      private inTransaction: boolean
    ) {}

    set(values: Record<string, unknown>) {
      this.values = values;
      return this;
    }
    where(condition?: unknown) {
      this.condition = condition;
      return this;
    }
    returning(selection?: unknown) {
      this.returningFlag = true;
      this.returningSelection = selection;
      return this;
    }
    private run(): Promise<unknown> {
      this.result ??= (async () => {
        const { parsed, params } = parseCondition(this.condition);
        const info = {
          table: this.table,
          values: this.values,
          where: this.condition,
          params,
          returningSelection: this.returningSelection,
          returning: this.returningFlag,
          inTransaction: this.inTransaction,
        };
        statements.push({
          kind: 'update',
          table: this.table,
          values: this.values,
          where: config.parseWhere ? parsed : this.condition,
          params,
          returning: this.returningFlag,
          inTransaction: this.inTransaction,
        });
        return config.update ? await config.update(info) : undefined;
      })();
      return this.result;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  class DeleteQuery {
    private condition: unknown = undefined;
    private result: Promise<unknown> | undefined;
    constructor(
      private table: unknown,
      private inTransaction: boolean
    ) {}

    where(condition?: unknown) {
      this.condition = condition;
      return this;
    }
    returning() {
      return this;
    }
    private run(): Promise<unknown> {
      this.result ??= (async () => {
        const { parsed, params } = parseCondition(this.condition);
        statements.push({
          kind: 'delete',
          table: this.table,
          where: config.parseWhere ? parsed : this.condition,
          params,
          inTransaction: this.inTransaction,
        });
        if (config.delete) {
          return await config.delete({
            table: this.table,
            where: this.condition,
            params,
            inTransaction: this.inTransaction,
          });
        }
        return config.defaultDeleteResult ?? [];
      })();
      return this.result;
    }
    then<TResult1 = unknown, TResult2 = never>(
      onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return this.run().then(onfulfilled, onrejected);
    }
  }

  const makeDb = (inTransaction: boolean): Record<string, unknown> => ({
    select: (selection?: unknown) => new SelectQuery(selection, inTransaction),
    insert: (table: unknown) => new InsertQuery(table, inTransaction),
    update: (table: unknown) => new UpdateQuery(table, inTransaction),
    delete: (table: unknown) => new DeleteQuery(table, inTransaction),
    transaction: async (body: (tx: unknown) => unknown, options?: unknown) => {
      const txDb = makeDb(true);
      if (config.transaction) {
        return await config.transaction({ body, options, txDb });
      }
      if (config.recordTransactionStatement !== false) {
        statements.push({ kind: 'transaction', options });
      }
      return await body(txDb);
    },
  });

  const db = makeDb(false);

  return {
    db: db as unknown as TDb,
    statements,
    events,
    state: { statements, events },
  };
}

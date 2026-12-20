type AfterCommitHook = () => void;

type TransactionContext = {
  root: object | null;
  hooks: AfterCommitHook[];
  transactions: Set<object>;
};

const contexts = new WeakMap<object, TransactionContext>();
const wrappedConnections = new WeakSet<object>();

function finishContext(context: TransactionContext, committed: boolean): void {
  for (const transaction of context.transactions) contexts.delete(transaction);
  if (!committed) return;
  for (const hook of context.hooks) {
    try {
      hook();
    } catch (error) {
      console.error(
        '[drizzle] after-commit hook failed: %s',
        error instanceof Error ? error.name : 'UnknownError'
      );
    }
  }
}

/** Marks `transaction` as backed by a context whose hooks run only if it commits. */
export function registerDrizzleTransaction(
  transaction: object,
  context?: TransactionContext
): void {
  if (contexts.has(transaction)) return;
  const activeContext = context ?? { root: transaction, hooks: [], transactions: new Set() };
  activeContext.root ??= transaction;
  activeContext.transactions.add(transaction);
  contexts.set(transaction, activeContext);
}

/** Whether `transaction` was opened through a tracked transaction connection. */
export function isRegisteredDrizzleTransaction(transaction: object): boolean {
  return contexts.has(transaction);
}

/** Schedules `hook` to run after the transaction that owns `transaction` commits. */
export function afterDrizzleTransactionCommit(transaction: object, hook: AfterCommitHook): void {
  const context = contexts.get(transaction);
  if (!context) {
    throw new Error('Cannot schedule an after-commit hook on an untracked transaction');
  }
  context.hooks.push(hook);
}

/** Completes a tracked root transaction, running its hooks only after a successful commit. */
export function completeDrizzleTransaction(transaction: object, committed: boolean): void {
  const context = contexts.get(transaction);
  if (!context || context.root !== transaction) return;
  finishContext(context, committed);
}

type TransactionMethod = (
  callback: (transaction: object) => Promise<unknown>,
  config?: unknown
) => Promise<unknown>;

function instrumentNestedTransactions(transaction: object, context: TransactionContext): void {
  const nested = (transaction as { transaction?: unknown }).transaction;
  if (typeof nested !== 'function') return;
  (transaction as { transaction: unknown }).transaction = async function (
    callback: (nestedTransaction: object) => Promise<unknown>,
    config?: unknown
  ): Promise<unknown> {
    return await (nested as TransactionMethod).call(
      transaction,
      async (nestedTransaction: object) => {
        registerDrizzleTransaction(nestedTransaction, context);
        instrumentNestedTransactions(nestedTransaction, context);
        return await callback(nestedTransaction);
      },
      config
    );
  };
}

/**
 * Wraps a Drizzle connection's `transaction` method so after-commit hooks registered by a
 * transaction's callers run only once the root transaction actually commits, and are dropped
 * when it rolls back. Nested transactions share their root's hooks.
 */
export function installDrizzleTransactionCommitHooks<T extends object>(connection: T): T {
  if (wrappedConnections.has(connection)) return connection;
  const originalTransaction = (connection as { transaction?: unknown }).transaction;
  if (typeof originalTransaction !== 'function') return connection;
  const wrappedTransaction = async function (
    callback: (transaction: object) => Promise<unknown>,
    config?: unknown
  ): Promise<unknown> {
    let context: TransactionContext | null = null;
    let committed = false;
    try {
      const result = await (originalTransaction as TransactionMethod).call(
        connection,
        async (transaction: object) => {
          context = { root: transaction, hooks: [], transactions: new Set() };
          registerDrizzleTransaction(transaction, context);
          instrumentNestedTransactions(transaction, context);
          return await callback(transaction);
        },
        config
      );
      committed = true;
      return result;
    } finally {
      if (context) finishContext(context, committed);
    }
  };
  (connection as { transaction: unknown }).transaction = wrappedTransaction;
  wrappedConnections.add(connection);
  return connection;
}

import type { Client } from 'pg';
import { getPostgresErrorCode } from '../../lib/db-errors';

export const TEMPLATE_LOCKED_SQLSTATE = '55006';
const DEFAULT_CLONE_MAX_ATTEMPTS = 5;
const CLONE_RETRY_BACKOFF_MS = [50, 150, 350, 700] as const;

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export type CloneTemplateDatabaseErrorContext = {
  code: string | null;
  attempt: number;
  maxAttempts: number;
  retryExhausted: boolean;
  quotedDatabaseName: string;
  quotedTemplateName: string;
};

type CloneTemplateDatabaseOptions = {
  adminClient: Pick<Client, 'query'>;
  dbName: string;
  templateName: string;
  maxAttempts?: number;
  createError: (error: unknown, context: CloneTemplateDatabaseErrorContext) => Error;
};

export async function cloneTemplateDatabase({
  adminClient,
  dbName,
  templateName,
  maxAttempts = DEFAULT_CLONE_MAX_ATTEMPTS,
  createError,
}: CloneTemplateDatabaseOptions): Promise<void> {
  const quotedDatabaseName = quoteIdentifier(dbName);
  const quotedTemplateName = quoteIdentifier(templateName);
  for (let attempt = 1; ; attempt++) {
    try {
      await adminClient.query(
        `CREATE DATABASE ${quotedDatabaseName} TEMPLATE ${quotedTemplateName}`
      );
      return;
    } catch (error) {
      const code = getPostgresErrorCode(error);
      const retryExhausted = code === TEMPLATE_LOCKED_SQLSTATE && attempt >= maxAttempts;
      if (code !== TEMPLATE_LOCKED_SQLSTATE || retryExhausted) {
        throw createError(error, {
          code,
          attempt,
          maxAttempts,
          retryExhausted,
          quotedDatabaseName,
          quotedTemplateName,
        });
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      const backoffIndex = Math.min(attempt - 1, CLONE_RETRY_BACKOFF_MS.length - 1);
      setTimeout(resolve, CLONE_RETRY_BACKOFF_MS[backoffIndex]);
      await promise;
    }
  }
}

import {
  AccountCheckAnswerSchema,
  AccountImportAnswerSchema,
  AccountImportRequestSchema,
  UTS_ACCOUNT_CHECK_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_INTERNAL_AUDIENCE,
  type AccountImportRequest,
} from './subjects';
import { UTS_ENDPOINTS } from './environment';

type OperatorScope = typeof UTS_ACCOUNT_IMPORT_SCOPE | typeof UTS_ACCOUNT_CHECK_SCOPE;

export function createUtsAccountOperator({
  issuer = UTS_ENDPOINTS.production.issuer,
  mint,
  fetchImpl = fetch,
}: {
  issuer?: string;
  mint: (request: {
    audience: typeof UTS_INTERNAL_AUDIENCE;
    scope: OperatorScope;
  }) => Promise<string>;
  fetchImpl?: typeof fetch;
}) {
  async function send(path: string, scope: OperatorScope, data: object) {
    try {
      const token = await mint({ audience: UTS_INTERNAL_AUDIENCE, scope });
      const response = await fetchImpl(new URL(path, issuer), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      const body: unknown = await response.json();
      return { status: response.status, body };
    } catch {
      return null;
    }
  }

  return {
    async importAccount(snapshot: AccountImportRequest) {
      const request = AccountImportRequestSchema.safeParse(snapshot);
      if (!request.success) return { outcome: 'unsupported_snapshot' } as const;
      const response = await send(UTS_ACCOUNT_IMPORT_PATH, UTS_ACCOUNT_IMPORT_SCOPE, request.data);
      const answer = AccountImportAnswerSchema.safeParse(response?.body).data;
      if (answer?.outcome === 'imported' || answer?.outcome === 'already_imported') {
        if (response?.status === 200 && answer.account_id === request.data.app_user_id) {
          return { outcome: answer.outcome };
        }
      } else if (
        (answer?.outcome === 'refused' || answer?.outcome === 'retry_later') &&
        response?.status === 409
      ) {
        return { outcome: answer.outcome, error: answer.error };
      }
      return { outcome: 'unavailable' } as const;
    },
    async checkAccount(appUserId: string) {
      const response = await send(UTS_ACCOUNT_CHECK_PATH, UTS_ACCOUNT_CHECK_SCOPE, {
        app_user_id: appUserId,
      });
      return response?.status === 200
        ? (AccountCheckAnswerSchema.safeParse(response.body).data ?? null)
        : null;
    },
  };
}

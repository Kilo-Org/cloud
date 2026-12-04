import {
  type AccountImportContinuityRead,
  AccountImportContinuitySchema,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
} from './account-import-continuity';
import {
  AccountCheckAnswerSchema,
  AccountImportAnswerSchema,
  AccountImportRequestSchema,
  canAttestPortableImport,
  UTS_ACCOUNT_EMAIL_EXISTS_PATH,
  UTS_ACCOUNT_EMAIL_RESERVED_PATH,
  UTS_ACCOUNT_CHECK_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_EXACT_PORTABLE_REPLAY,
  UTS_IMPORT_REPLAY_HEADER,
  UTS_INTERNAL_AUDIENCE,
  UTS_SUBJECT_OPERATIONS,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  SubjectOperationAnswerSchema,
  type SubjectOperationAnswer,
  type AccountImportRequest,
  type AccountImportAnswer,
  WebMirrorImportRequestSchema,
  type WebMirrorImportRequest,
  type ImportReplayMode,
} from './subjects';
import { UTS_ENDPOINTS } from './environment';

type OperatorScope =
  | typeof UTS_ACCOUNT_IMPORT_SCOPE
  | typeof UTS_ACCOUNT_CHECK_SCOPE
  | typeof UTS_SUBJECT_OPERATIONS.revoke.scope;

export type AccountImportResult =
  | Omit<Extract<AccountImportAnswer, { outcome: 'imported' }>, 'account_id'>
  | Omit<Extract<AccountImportAnswer, { outcome: 'already_imported' }>, 'account_id'>
  | Extract<AccountImportAnswer, { outcome: 'refused' | 'retry_later' }>
  | { outcome: 'unsupported_snapshot' | 'unavailable' };

export type AccountRetireResult =
  | { outcome: 'applied' | 'already_applied' | 'no_subject' }
  | Extract<SubjectOperationAnswer, { outcome: 'refused' }>
  | { outcome: 'unavailable' };

export type AccountImportDelivery = {
  result: AccountImportResult;
  status: number | null;
  retryAfterMs: number;
};

function retryAfterMs(value: string | null): number {
  if (value === null) return 0;
  if (/^\d+$/.test(value)) return Math.min(Number(value), 2_147_483_647) * 1000;
  const date = new Date(value);
  return date.toUTCString() === value ? Math.max(0, date.getTime() - Date.now()) : 0;
}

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
  async function send(
    path: string,
    scope: OperatorScope,
    data: object,
    deadline?: AbortSignal,
    exactReplay?: ImportReplayMode
  ) {
    try {
      deadline?.throwIfAborted();
      const token = await mint({ audience: UTS_INTERNAL_AUDIENCE, scope });
      deadline?.throwIfAborted();
      const response = await fetchImpl(new URL(path, issuer), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(exactReplay ? { [UTS_IMPORT_REPLAY_HEADER]: exactReplay } : {}),
        },
        body: JSON.stringify(data),
        redirect: 'error',
        signal:
          deadline === undefined
            ? AbortSignal.timeout(8_000)
            : AbortSignal.any([deadline, AbortSignal.timeout(8_000)]),
      });
      const body: unknown = await response.json().catch(() => null);
      return {
        status: response.status,
        body,
        retryAfterMs: retryAfterMs(response.headers.get('Retry-After')),
      };
    } catch {
      return null;
    }
  }

  async function deliverImport(
    snapshot: AccountImportRequest | WebMirrorImportRequest,
    deadline?: AbortSignal,
    exactReplay?: ImportReplayMode
  ): Promise<AccountImportDelivery> {
    const mirror = 'mode' in snapshot;
    const request = mirror
      ? WebMirrorImportRequestSchema.safeParse(snapshot)
      : AccountImportRequestSchema.safeParse(snapshot);
    if (
      !request.success ||
      (exactReplay === UTS_EXACT_PORTABLE_REPLAY &&
        (mirror || request.data.status === 'deleted' || !canAttestPortableImport(request.data)))
    ) {
      return { result: { outcome: 'unsupported_snapshot' }, status: null, retryAfterMs: 0 };
    }
    const response = await send(
      UTS_ACCOUNT_IMPORT_PATH,
      UTS_ACCOUNT_IMPORT_SCOPE,
      request.data,
      deadline,
      exactReplay
    );
    const answer = AccountImportAnswerSchema.safeParse(response?.body).data;
    let result: AccountImportResult = { outcome: 'unavailable' };
    if (answer?.outcome === 'imported' || answer?.outcome === 'already_imported') {
      if (
        response?.status === 200 &&
        answer.account_id === request.data.app_user_id &&
        answer.source_version === (mirror ? request.data.source_version : undefined)
      ) {
        const { account_id: _accountId, ...receipt } = answer;
        if (!('replay_attestation' in receipt) || receipt.replay_attestation === exactReplay) {
          result = receipt;
        }
      }
    } else if (response?.status === 409) {
      if (answer?.outcome === 'refused' || answer?.outcome === 'retry_later') result = answer;
    }
    return { result, status: response?.status ?? null, retryAfterMs: response?.retryAfterMs ?? 0 };
  }

  async function checkPrimary(path: string, data: object) {
    const deadline = AbortSignal.timeout(2_000);
    const timeout = Promise.withResolvers<null>();
    const onAbort = () => timeout.resolve(null);
    deadline.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await Promise.race([
        send(path, UTS_ACCOUNT_CHECK_SCOPE, data, deadline),
        timeout.promise,
      ]);
      return response?.status === 200
        ? (AccountCheckAnswerSchema.safeParse(response.body).data?.exists ?? null)
        : null;
    } finally {
      deadline.removeEventListener('abort', onAbort);
    }
  }

  return {
    deliverAccountImport(
      snapshot: AccountImportRequest | WebMirrorImportRequest,
      deadline?: AbortSignal
    ) {
      return deliverImport(snapshot, deadline);
    },
    async readImportContinuity(
      this: void,
      deadline?: AbortSignal
    ): Promise<AccountImportContinuityRead> {
      const timeout = AbortSignal.timeout(8_000);
      const signal = deadline === undefined ? timeout : AbortSignal.any([deadline, timeout]);
      if (signal.aborted) return { status: 'unavailable', retryAfterMs: 0 };
      const aborted = Promise.withResolvers<null>();
      const onAbort = () => aborted.resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const response = await Promise.race([
          send(UTS_ACCOUNT_IMPORT_CONTINUITY_PATH, UTS_ACCOUNT_IMPORT_SCOPE, {}, signal),
          aborted.promise,
        ]);
        if (response === null || response.status === 429 || response.status >= 500) {
          return { status: 'unavailable', retryAfterMs: response?.retryAfterMs ?? 0 };
        }
        if (response.status !== 200) return { status: 'invalid' };
        const registrations = AccountImportContinuitySchema.safeParse(response.body).data;
        return registrations ? { status: 'read', registrations } : { status: 'invalid' };
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
    async importAccount(
      snapshot: AccountImportRequest,
      { exactReplay }: { exactReplay?: ImportReplayMode } = {}
    ) {
      return (await deliverImport(snapshot, undefined, exactReplay)).result;
    },
    async checkAccount(appUserId: string) {
      const response = await send(UTS_ACCOUNT_CHECK_PATH, UTS_ACCOUNT_CHECK_SCOPE, {
        app_user_id: appUserId,
      });
      return response?.status === 200
        ? (AccountCheckAnswerSchema.safeParse(response.body).data ?? null)
        : null;
    },
    /**
     * Deletes one UTS account (`POST /internal/subjects/revoke`, reason `account_deleted`): UTS
     * revokes its sessions and grants, writes the subject's tombstone and deletes the account with
     * its sign-in methods. A repeat after the account is gone answers `already_applied`, so a retry
     * after `unavailable` is safe.
     */
    async retireAccount(subject: string, actor: string): Promise<AccountRetireResult> {
      const operationId = crypto.randomUUID();
      const response = await send(
        `${UTS_SUBJECT_OPERATIONS_PATH_PREFIX}revoke`,
        UTS_SUBJECT_OPERATIONS.revoke.scope,
        {
          operation_id: operationId,
          subject,
          reason: 'account_deleted',
          actor,
          // A deletion applies whatever the order of earlier authority versions.
          source_version: 0,
        }
      );
      const answer = SubjectOperationAnswerSchema.safeParse(response?.body).data;
      if (response?.status === 409 && answer?.outcome === 'refused') return answer;
      if (
        response?.status === 200 &&
        (answer?.outcome === 'applied' ||
          answer?.outcome === 'already_applied' ||
          answer?.outcome === 'no_subject') &&
        answer.operation_id === operationId
      ) {
        return { outcome: answer.outcome };
      }
      return { outcome: 'unavailable' };
    },
    emailExists(email: string) {
      return checkPrimary(UTS_ACCOUNT_EMAIL_EXISTS_PATH, { email });
    },
    emailReserved(appUserId: string, email: string) {
      return checkPrimary(UTS_ACCOUNT_EMAIL_RESERVED_PATH, { app_user_id: appUserId, email });
    },
  };
}

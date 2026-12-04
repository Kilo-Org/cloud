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
  UTS_ACCOUNT_CHECK_PATH,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
  GuidedImportStatusAnswerSchema,
  UTS_GUIDED_IMPORT_STATUS_PATH,
  UTS_IMPORT_REPLAY_HEADER,
  UTS_INTERNAL_AUDIENCE,
  type AccountImportRequest,
  type AccountImportAnswer,
  WebMirrorImportRequestSchema,
  type WebMirrorImportRequest,
  type ImportReplayMode,
} from './subjects';
import { UTS_ENDPOINTS } from './environment';
import { GuidedAccountImportRequestSchema, type GuidedImportEvidence } from './guided-migration';

type OperatorScope = typeof UTS_ACCOUNT_IMPORT_SCOPE | typeof UTS_ACCOUNT_CHECK_SCOPE;

export type AccountImportResult =
  | Omit<Extract<AccountImportAnswer, { outcome: 'imported' }>, 'account_id'>
  | Omit<Extract<AccountImportAnswer, { outcome: 'already_imported' }>, 'account_id'>
  | Extract<AccountImportAnswer, { outcome: 'refused' | 'retry_later' }>
  | { outcome: 'unsupported_snapshot' | 'unavailable' };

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
    exactReplay?: ImportReplayMode,
    guidedImport?: GuidedImportEvidence
  ): Promise<AccountImportDelivery> {
    const mirror = 'mode' in snapshot;
    const request = mirror
      ? WebMirrorImportRequestSchema.safeParse(snapshot)
      : exactReplay !== undefined && guidedImport !== undefined
        ? GuidedAccountImportRequestSchema.safeParse({ ...snapshot, guided_import: guidedImport })
        : AccountImportRequestSchema.safeParse(snapshot);
    if (
      (guidedImport !== undefined && exactReplay === undefined) ||
      (mirror && exactReplay !== undefined) ||
      !request.success ||
      (exactReplay === UTS_EXACT_PORTABLE_REPLAY &&
        (guidedImport !== undefined ||
          request.data.status === 'deleted' ||
          !canAttestPortableImport(request.data))) ||
      (exactReplay === UTS_EXACT_IMPORT_REPLAY &&
        (request.data.status === 'deleted' ||
          !request.data.verified_identities.some(
            identity => identity.legacy_provider_subject !== undefined
          )))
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
        if (!receipt.replay_attestation || receipt.replay_attestation === exactReplay) {
          result = receipt;
        }
      }
    } else if (response?.status === 409) {
      if (answer?.outcome === 'refused' || answer?.outcome === 'retry_later') result = answer;
    }
    return { result, status: response?.status ?? null, retryAfterMs: response?.retryAfterMs ?? 0 };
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
      {
        exactReplay,
        guidedImport,
      }: { exactReplay?: ImportReplayMode; guidedImport?: GuidedImportEvidence | undefined } = {}
    ) {
      return (await deliverImport(snapshot, undefined, exactReplay, guidedImport)).result;
    },
    async readGuidedImportStatus(appUserId: string) {
      const response = await send(UTS_GUIDED_IMPORT_STATUS_PATH, UTS_ACCOUNT_IMPORT_SCOPE, {
        app_user_id: appUserId,
      });
      return response?.status === 200
        ? (GuidedImportStatusAnswerSchema.safeParse(response.body).data ?? null)
        : null;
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

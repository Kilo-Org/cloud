import {
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_DEV_DELETE_PATH,
  STS_SECRET_CRUD_DEV_LIST_PATH,
  STS_SECRET_CRUD_DEV_READ_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_REJECT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
  SecretCrudApproveRequestSchema,
  SecretCrudDevDeleteRequestSchema,
  SecretCrudDevListRequestSchema,
  SecretCrudDevReadRequestSchema,
  SecretCrudDevWriteRequestSchema,
  SecretCrudExecuteDeleteRequestSchema,
  SecretCrudExecuteWriteRequestSchema,
  SecretCrudListMetadataRequestSchema,
  SecretCrudOpenSlotRequestSchema,
  SecretCrudRejectRequestSchema,
  SecretCrudSubmitRequestSchema,
  SecretCrudValidateCreateRequestSchema,
  isMintingFolder,
  type SecretCrudPath,
  type SecretCrudRefusalReason,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import type { SecretCrudDO } from '../dos/SecretCrudDO';
import type { ManagerConfig } from '../env';
import type { FolderRead, InfisicalClient } from '../infisical/client';
import type { Policy } from '../policy/schema';
import { checkAxiomZeroReads } from './axiom';
import {
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
  duplicateOfShared,
  gateForOperation,
  referencedByInfisicalValue,
  sha256Hex,
} from './gates';
import { approverRefusal, type StaffIdentity } from './staff-token';
import type { SecretChangeRow } from './state';

/**
 * Every secret-CRUD route's business logic (Step 14). The HTTP layer has already verified the
 * scoped `web` STS token and the staff member's UTS token; `staff.sub` here is cryptographic,
 * never BFF-asserted. All Infisical calls and the approval ledger live on this side of the
 * boundary. No production value read exists in this file.
 */

export type SecretCrudLedger = Pick<
  DurableObjectStub<SecretCrudDO>,
  | 'submit'
  | 'list'
  | 'approve'
  | 'reject'
  | 'openSlot'
  | 'consumeSlot'
  | 'target'
  | 'markExecuted'
  | 'markFailed'
>;

export type SecretCrudDeps = {
  /** The CRUD manager identity config, or null when not provisioned (all routes 503). */
  crud: ManagerConfig | null;
  client: Pick<
    InfisicalClient,
    'readAllForCrud' | 'writeSecretForCrud' | 'deleteSecretForCrud'
  > | null;
  ledger: SecretCrudLedger;
  policies: readonly Policy[];
  superAdmins: readonly string[];
  axiomToken: string | null;
  now?: () => number;
};

const DEV_ENVIRONMENT_SLUG = 'dev';
const UNAVAILABLE: SecretCrudResult = { status: 'unavailable', retryAfterSeconds: 30 };
const INVALID: SecretCrudResult = { status: 'invalid_request' };

function refused(reason: SecretCrudRefusalReason): SecretCrudResult {
  return { status: 'refused', reason };
}

async function readAll(deps: SecretCrudDeps, environmentSlug: string): Promise<FolderRead | null> {
  if (deps.client === null) return null;
  const read = await deps.client.readAllForCrud(environmentSlug);
  return read.status === 'fresh' ? read : null;
}

function metadata(read: FolderRead & { status: 'fresh' }) {
  return read.entries
    .filter(entry => !isMintingFolder(entry.path))
    .map(entry => ({
      folder: entry.path,
      key: entry.name,
      version: entry.version,
      updatedAt: entry.updatedAt ?? null,
    }))
    .sort((a, b) => `${a.folder}/${a.key}`.localeCompare(`${b.folder}/${b.key}`));
}

export async function serveSecretCrud(
  path: SecretCrudPath,
  body: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps
): Promise<SecretCrudResult> {
  if (deps.crud === null || deps.client === null) return { status: 'not_configured' };
  const now = deps.now ?? Date.now;
  const prodSlug = deps.crud.environmentSlug;
  const client = deps.client;

  switch (path) {
    case STS_SECRET_CRUD_LIST_METADATA_PATH: {
      if (!SecretCrudListMetadataRequestSchema.safeParse(body).success) return INVALID;
      const read = await readAll(deps, prodSlug);
      if (read === null || read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: metadata(read) };
    }

    case STS_SECRET_CRUD_VALIDATE_CREATE_PATH: {
      const parsed = SecretCrudValidateCreateRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const gate = gateForOperation(
        deps.policies,
        parsed.data.operation,
        parsed.data.folder,
        parsed.data.key
      );
      return gate.ok ? { status: 'ok' } : refused(gate.reason);
    }

    case STS_SECRET_CRUD_SUBMIT_REQUEST_PATH: {
      const parsed = SecretCrudSubmitRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const gate = gateForOperation(
        deps.policies,
        parsed.data.operation,
        parsed.data.folder,
        parsed.data.key
      );
      if (!gate.ok) return refused(gate.reason);
      const result = await deps.ledger.submit({
        id: crypto.randomUUID(),
        operation: parsed.data.operation,
        folder: parsed.data.folder,
        key: parsed.data.key,
        reasonCode: parsed.data.reasonCode,
        ticketRef: parsed.data.ticketRef,
        requesterSub: staff.sub,
        now: now(),
      });
      return result.ok ? { status: 'ok', request: result.request } : refused(result.reason);
    }

    case STS_SECRET_CRUD_LIST_REQUESTS_PATH: {
      const requests = await deps.ledger.list({ now: now(), limit: 200 });
      return { status: 'ok', requests };
    }

    case STS_SECRET_CRUD_APPROVE_PATH:
    case STS_SECRET_CRUD_REJECT_PATH: {
      const schema =
        path === STS_SECRET_CRUD_APPROVE_PATH
          ? SecretCrudApproveRequestSchema
          : SecretCrudRejectRequestSchema;
      const parsed = schema.safeParse(body);
      if (!parsed.success) return INVALID;
      const refusal = approverRefusal(staff, deps.superAdmins, Math.floor(now() / 1000));
      if (refusal !== null) return refused(refusal);
      const result =
        path === STS_SECRET_CRUD_APPROVE_PATH
          ? await deps.ledger.approve({
              requestId: parsed.data.requestId,
              approverSub: staff.sub,
              now: now(),
            })
          : await deps.ledger.reject({
              requestId: parsed.data.requestId,
              approverSub: staff.sub,
              now: now(),
            });
      if (!result.ok) return refused(result.reason);
      return {
        status: 'ok',
        request: result.request,
        ...(result.fullyApproved === undefined ? {} : { fullyApproved: result.fullyApproved }),
      };
    }

    case STS_SECRET_CRUD_OPEN_SLOT_PATH: {
      const parsed = SecretCrudOpenSlotRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const slotToken = bufferToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const result = await deps.ledger.openSlot({
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        slotTokenHash: await sha256Hex(slotToken),
        now: now(),
      });
      if (!result.ok) return refused(result.reason);
      // The plaintext leaves exactly once, to the verified requester over this response.
      return { status: 'ok', request: result.request, slotToken };
    }

    case STS_SECRET_CRUD_EXECUTE_WRITE_PATH: {
      const parsed = SecretCrudExecuteWriteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const target: SecretChangeRow | null = await deps.ledger.target({
        requestId: parsed.data.requestId,
        now: now(),
      });
      if (target === null) return refused('not_found');
      // Re-run the policy gate at write time: policy may have changed since approval.
      const gate = checkProductionWriteTarget(deps.policies, target.folder, target.key);
      if (!gate.ok) return refused(gate.reason);
      const consumed = await deps.ledger.consumeSlot({
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        slotTokenHash: await sha256Hex(parsed.data.slotToken),
        now: now(),
      });
      if (!consumed.ok) return refused(consumed.reason);
      const read = await readAll(deps, prodSlug);
      if (read === null || read.status !== 'fresh') return UNAVAILABLE;
      const duplicate = await duplicateOfShared(read.entries, parsed.data.value);
      if (duplicate !== null && !parsed.data.acknowledgeDuplicateOfShared) {
        // Slot stays consumed; the requester re-opens it (still inside the window) to retry.
        return { status: 'refused', reason: 'duplicate_of_shared', duplicateOfShared: duplicate };
      }
      const blindFingerprint = await sha256Hex(parsed.data.value);
      const written = await client.writeSecretForCrud({
        environmentSlug: prodSlug,
        folder: target.folder,
        key: target.key,
        value: parsed.data.value,
        operation: target.operation === 'create' ? 'create' : 'update',
      });
      if (written.status === 'conflict') return refused('already_exists');
      if (written.status === 'not_found') return refused('not_found');
      if (written.status !== 'ok') return UNAVAILABLE;
      const done = await deps.ledger.markExecuted({
        requestId: parsed.data.requestId,
        blindFingerprint,
        infisicalVersion: written.version,
        now: now(),
      });
      if (!done.ok) return refused(done.reason);
      return {
        status: 'ok',
        request: done.request,
        version: written.version,
        blindFingerprint,
        duplicateOfShared: duplicate,
      };
    }

    case STS_SECRET_CRUD_EXECUTE_DELETE_PATH: {
      const parsed = SecretCrudExecuteDeleteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const target = await deps.ledger.target({ requestId: parsed.data.requestId, now: now() });
      if (target === null) return refused('not_found');
      if (target.status !== 'approved_awaiting_write') {
        return refused('request_not_awaiting_write');
      }
      if (target.operation !== 'delete') return refused('request_not_awaiting_write');
      const refs = checkZeroPolicyRefs(deps.policies, target.folder, target.key);
      if (!refs.ok) return refused(refs.reason);
      const read = await readAll(deps, prodSlug);
      if (read === null || read.status !== 'fresh') return UNAVAILABLE;
      if (referencedByInfisicalValue(read.entries, target.folder, target.key)) {
        return refused('still_referenced_in_policy');
      }
      const axiom = await checkAxiomZeroReads({
        token: deps.axiomToken,
        folder: target.folder,
        key: target.key,
      });
      if (!axiom.ok) return refused(axiom.reason);
      const deleted = await client.deleteSecretForCrud({
        environmentSlug: prodSlug,
        folder: target.folder,
        key: target.key,
      });
      if (deleted.status === 'not_found') return refused('not_found');
      if (deleted.status !== 'ok') return UNAVAILABLE;
      const done = await deps.ledger.markExecuted({
        requestId: parsed.data.requestId,
        blindFingerprint: null,
        infisicalVersion: null,
        now: now(),
      });
      if (!done.ok) return refused(done.reason);
      return { status: 'ok', request: done.request };
    }

    case STS_SECRET_CRUD_DEV_LIST_PATH: {
      if (!SecretCrudDevListRequestSchema.safeParse(body).success) return INVALID;
      const read = await readAll(deps, DEV_ENVIRONMENT_SLUG);
      if (read === null || read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: metadata(read) };
    }

    case STS_SECRET_CRUD_DEV_READ_PATH: {
      const parsed = SecretCrudDevReadRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const read = await readAll(deps, DEV_ENVIRONMENT_SLUG);
      if (read === null || read.status !== 'fresh') return UNAVAILABLE;
      const entry = read.entries.find(
        candidate => candidate.path === parsed.data.folder && candidate.name === parsed.data.key
      );
      if (entry === undefined) return refused('not_found');
      return { status: 'ok', value: entry.value, version: entry.version };
    }

    case STS_SECRET_CRUD_DEV_WRITE_PATH: {
      const parsed = SecretCrudDevWriteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const written = await client.writeSecretForCrud({
        environmentSlug: DEV_ENVIRONMENT_SLUG,
        folder: parsed.data.folder,
        key: parsed.data.key,
        value: parsed.data.value,
        operation: parsed.data.operation,
      });
      if (written.status === 'conflict') return refused('already_exists');
      if (written.status === 'not_found') return refused('not_found');
      if (written.status !== 'ok') return UNAVAILABLE;
      return { status: 'ok', version: written.version };
    }

    case STS_SECRET_CRUD_DEV_DELETE_PATH: {
      const parsed = SecretCrudDevDeleteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const deleted = await client.deleteSecretForCrud({
        environmentSlug: DEV_ENVIRONMENT_SLUG,
        folder: parsed.data.folder,
        key: parsed.data.key,
      });
      if (deleted.status === 'not_found') return refused('not_found');
      if (deleted.status !== 'ok') return UNAVAILABLE;
      return { status: 'ok' };
    }
  }
}

function bufferToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

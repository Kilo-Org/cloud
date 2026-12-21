import { WorkerEntrypoint } from 'cloudflare:workers';
import {
  userDataExportPageParamsSchema,
  type CliSessionsV2ExportPage,
  type SessionClosedTurnExportPage,
  type SessionTranscriptExportPage,
  type UserDataExportPageParams,
  type UserDataExportRpcMethods,
} from '@kilocode/session-ingest-contracts';
import { STS_SESSION_INGEST_RPC_USER_DATA_EXPORT } from '@kilocode/sts-contracts';
import { createInternalRpcReceiver } from '@kilocode/worker-utils/internal-service-receiver';
import { serviceBindingCallerSchema } from '@kilocode/worker-utils/service-binding-caller';
import type { Env } from './env';
import {
  listCliSessionsV2Page,
  listSessionClosedTurnsPage,
  readSessionTranscriptsPage,
} from './services/user-data-export';

/**
 * The one receiver of the `user-data-export` workload's `session-ingest:rpc.user-data-export`
 * token. Separate from the Cloud Agent RPC receiver so admitting this caller never widens an
 * existing cloud-agent route or permission.
 */
export const userDataExportRpcReceiver = createInternalRpcReceiver({
  receiver: 'session-ingest',
  audience: STS_SESSION_INGEST_RPC_USER_DATA_EXPORT.audience,
});

export const userDataExportRpcRoute = {
  scope: STS_SESSION_INGEST_RPC_USER_DATA_EXPORT.scope,
  workloads: ['user-data-export'],
};

export const userDataExportBindingCaller = serviceBindingCallerSchema(['user-data-export']);

const REFUSED = 'Session Ingest RPC caller refused';
const UNAVAILABLE = 'Session Ingest RPC authentication unavailable';

/**
 * The dedicated entrypoint for user-data-export. It requires both a service binding stamped
 * with `props.caller = 'user-data-export'` and a live STS token carrying the dedicated
 * `session-ingest:rpc.user-data-export` scope; neither existing cloud-agent RPC permission
 * nor session access checks are widened by it.
 */
export class UserDataExportRPC extends WorkerEntrypoint<Env> implements UserDataExportRpcMethods {
  async #authorize(methodLabel: string, auth: unknown): Promise<void> {
    const parsedCaller = userDataExportBindingCaller.safeParse(this.ctx.props);
    if (!parsedCaller.success) throw new Error(REFUSED);
    const admission = await userDataExportRpcReceiver.admit(
      auth,
      this.env,
      { ...userDataExportRpcRoute, label: methodLabel },
      {
        waitUntil: p => this.ctx.waitUntil(p),
        mode: 'enforce',
        expectedCaller: parsedCaller.data.caller,
      }
    );
    if (admission.status === 'refused') throw new Error(REFUSED);
    if (admission.status === 'unavailable') throw new Error(UNAVAILABLE);
  }

  async listCliSessionsV2Page(
    params: UserDataExportPageParams,
    auth?: string
  ): Promise<CliSessionsV2ExportPage> {
    await this.#authorize('listCliSessionsV2Page', auth);
    return listCliSessionsV2Page(this.env, userDataExportPageParamsSchema.parse(params));
  }

  async listSessionClosedTurnsPage(
    params: UserDataExportPageParams,
    auth?: string
  ): Promise<SessionClosedTurnExportPage> {
    await this.#authorize('listSessionClosedTurnsPage', auth);
    return listSessionClosedTurnsPage(this.env, userDataExportPageParamsSchema.parse(params));
  }

  async readSessionTranscriptsPage(
    params: UserDataExportPageParams,
    auth?: string
  ): Promise<SessionTranscriptExportPage> {
    await this.#authorize('readSessionTranscriptsPage', auth);
    return readSessionTranscriptsPage(this.env, userDataExportPageParamsSchema.parse(params));
  }
}

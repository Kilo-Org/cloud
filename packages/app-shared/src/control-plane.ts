/**
 * The message the server puts on a mobile control-plane call that outlived its
 * procedure budget (`packages/web-shared/src/lib/trpc/control-plane-budget.ts`).
 *
 * The tRPC wire carries only the error code and message, so this string is the
 * one signal a client has for "the server was too slow to answer" — it must
 * stay identical on both sides, which is why it lives here.
 */
export const CONTROL_PLANE_TIMEOUT_MESSAGE = 'Control-plane request timed out';

/**
 * The tRPC error wire contract and client envelope readers shared by web and
 * mobile, re-exported through this existing package entrypoint.
 */
export {
  hasTrpcErrorEnvelope,
  parseTrpcErrorEnvelope,
  readTrpcErrorEnvelopeData,
  readTrpcErrorEnvelopeField,
  readTrpcErrorTopLevelCode,
  readTrpcZodFlattenedError,
  TrpcErrorClientDataSchema,
  TrpcErrorWireBaseSchema,
  TrpcZodFlattenedErrorSchema,
  type TrpcErrorClientData,
  type TrpcErrorEnvelope,
} from './trpc-error-wire';

/**
 * Canonical user-data-export lifecycle contract, re-exported through this
 * existing package entrypoint so the database schema, UTS contracts, Worker,
 * and web app share one definition without a separate package export.
 */
export {
  isActiveUserDataExportStatus,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_ACTIVE_STATUSES,
  USER_DATA_EXPORT_STATUS_SQL,
  USER_DATA_EXPORT_STATUSES,
  type UserDataExportActiveStatus,
  type UserDataExportStatus,
} from './user-data-export-status';

/**
 * Development-only fixture account and route paths, kept free of Workers-only imports so Node
 * end-to-end scripts can import the same values the development Worker handles. Only the
 * development entry (`src/dev-index.ts`) reaches this module, never the deployed `src/index.ts`.
 */
export { DEV_ACCOUNT_ID } from '@kilocode/uts-contracts';
export { DEV_ISSUANCE_OUTBOX_PATH } from './dev-issuance-path';

export const DEV_SIGN_PATH = '/__dev/sign';
export const DEV_FEED_STOP_PATH = '/__dev/feed/stop';
export const DEV_MAIL_PATH = '/__dev/mail';
export const DEV_AUTHORITY_FIXTURE_PATH = '/__dev/authority/organizations';

/**
 * `POST /__dev/tickets/redeem` with `{ ticket, audience, purpose, resource }` redeems as the
 * development redeemer `uts-ticket-test`, as its `TicketRedeemer` binding would, for the local
 * end-to-end run, which cannot hold a service binding.
 */
export const DEV_TICKET_REDEEM_PATH = '/__dev/tickets/redeem';

/**
 * `POST /__dev/manager/write` runs the rotation job's manager steps against the stand-in manager
 * of the local run.
 */
export const DEV_MANAGER_WRITE_PATH = '/__dev/manager/write';

/** `GET /__dev/rotation`: the login rotation object's phase and switch times, without passwords. */
export const DEV_ROTATION_PATH = '/__dev/rotation';

/** The notice routes under `/__dev/notices/` for the local end-to-end run. */
export const DEV_NOTICES_PATH = '/__dev/notices';
export const DEV_NOTICES_OUTBOX_PATH = `${DEV_NOTICES_PATH}/outbox`;
export const DEV_NOTICES_DISPATCH_PATH = `${DEV_NOTICES_PATH}/dispatch`;
export const DEV_NOTICES_CREDENTIAL_PATH = `${DEV_NOTICES_PATH}/credential`;
export const DEV_NOTICES_SWEEP_PATH = `${DEV_NOTICES_PATH}/sweep`;

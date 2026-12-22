/**
 * Single source of truth for the `scheduler_dispatch_lock` row IDs and the token prefixes
 * that the scheduler, queue admission, alias promotion, deploy and legacy-cancel scripts
 * share. Plain ESM so both TypeScript modules and Node scripts import the same values.
 */

/** Row 1: the dispatch pass lease and any live `operator-pause-*` hold. */
export const DISPATCH_LEASE_ID = 1;
/** Row 2: one run-initialization pass at a time. */
export const INITIALIZATION_LEASE_ID = 2;
/** Row 3: a deploy's intent to take the dispatch lock. */
export const DEPLOY_INTENT_LEASE_ID = 3;
/** Row 4: the alias-promotion readiness fence. */
export const ALIAS_READINESS_LEASE_ID = 4;

/** Prefix of an operator-issued pause token held on `DISPATCH_LEASE_ID`. */
export const OPERATOR_PAUSE_PREFIX = 'operator-pause-';
/** Prefix of a deploy script's intent token held on `DEPLOY_INTENT_LEASE_ID`. */
export const DEPLOY_INTENT_TOKEN_PREFIX = 'deploy-intent-';

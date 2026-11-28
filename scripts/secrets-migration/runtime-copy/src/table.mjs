// The reviewed row table of the runtime copier (M122; one row for M348): worker | binding |
// store/secret | Infisical target. Each row copies one production Secrets Store binding of one
// source Worker into one Create-only Infisical production target: in that Worker's own workload
// folder, or (M142) one of the exact core.mjs SHARED_TARGETS, created once by the first table
// Worker that binds it; a later Worker binding the same store entry proves parity in checks.mjs and
// creates nothing. Each change is a reviewed edit of this file plus, for a new Worker, its
// checks.mjs `WORKER_SOURCES` entry. Never a runtime parameter.
//
// One row at a time. The one-shot runtime-copy.yml run of 2026-11-28 carries only the row below;
// every other row was cut from this table for it. Re-adding a row is a reviewed table edit, made
// only when Cutover approves that Worker's copy and the target is still absent in Infisical.
//
// Not here (M142): /shared/OPENROUTER_API_KEY, created by a separate reviewed copy; the
// Notifications Expo token, its own one-shot run; the per-script Worker secrets, which have no
// copier route (M68). A Worker's rows can run only once its reader and STS policy are on main
// (checks.mjs `source_not_on_main`). Remove a row whose target already exists: Create-only
// refuses it.

import { tableOf } from './core.mjs';

const STORE = '342a86d9e3a94da698e82d0c6e2a36f0';
const row = (worker, binding, secretName, target) =>
  Object.freeze({ worker, binding, storeId: STORE, secretName, target });

/** The validated table: rows, problems, one batch per Worker and the Workers in table order. */
export const TABLE = tableOf(
  Object.freeze([
    row(
      'session-ingest',
      'SESSION_SHARE_JWT_SECRET_PROD',
      'SESSION_SHARE_JWT_SECRET_PROD',
      '/workloads/session-ingest/SESSION_SHARE_JWT_SECRET'
    ),
  ])
);

// The reviewed row table of the runtime copier (M122; one row for M348): worker | binding |
// store/secret | Infisical target. Each row copies one production Secrets Store binding of one
// source Worker into one Create-only Infisical production target: in that Worker's own workload
// folder, or (M142) one of the exact core.mjs SHARED_TARGETS, created once by the first table
// Worker that binds it; a later Worker binding the same store entry proves parity in checks.mjs and
// creates nothing. Each change is a reviewed edit of this file plus, for a new Worker, its
// checks.mjs `WORKER_SOURCES` entry. Never a runtime parameter.
//
// The D69 kilo-ops row below is the only copy in this table. It replaces the Session Ingest row
// main carries (#13091): the protected planner and driver admit exactly one source Worker, so a
// batch is a replacement table, never a second row in this one. Re-adding any other row requires
// Cutover's exact source and destination approval and a fresh target-absent readback. kilo-ops
// binds the shared O11Y_CF_AE_API_TOKEN entry as CF_ANALYTICS_API_KEY but has no row for it: Auto
// Routing owns that Create, this batch copies no analytics row, and the serving same-Store parity
// is verified separately.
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
    row('kilo-ops', 'GF_SECRET_KEY', 'GF_SECRET_KEY', '/workloads/kilo-ops/GF_SECRET_KEY'),
  ])
);

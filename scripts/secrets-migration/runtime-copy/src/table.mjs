// The reviewed row table of the runtime copier (M122; one row per batch): worker | binding |
// store/secret | Infisical target. Each row copies one production Secrets Store binding of one
// source Worker into one Create-only Infisical production target: in that Worker's own workload
// folder, or (M142) one of the exact core.mjs SHARED_TARGETS, created once by the first table
// Worker that binds it; a later Worker binding the same store entry proves parity in checks.mjs and
// creates nothing. Each change is a reviewed edit of this file plus, for a new Worker, its
// checks.mjs `WORKER_SOURCES` entry. Never a runtime parameter.
//
// The D69 kilo-ai-attribution row below is the current batch and the only confirmed copy.
// Replacing it requires the previous batch's exact result and cleanup recorded, Cutover's exact
// source and destination approval, and a fresh target-absent readback.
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
      'kilo-ai-attribution',
      'ADMIN_SECRET',
      'AI_ATTRIBUTION_ADMIN_SECRET_PROD',
      '/workloads/kilo-ai-attribution/ADMIN_SECRET'
    ),
  ])
);

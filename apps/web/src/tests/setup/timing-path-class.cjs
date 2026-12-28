'use strict';

// Path classes for web test files. The class weight is the shard weight when no timing manifest is
// available, and names the manifest class median used for a file the manifest does not list.

const INTEGRATION_WEIGHT = 8;
const ROUTER_WEIGHT = 4;
const API_ROUTE_WEIGHT = 3;
const UNIT_WEIGHT = 1;

function pathClassWeight(testPath) {
  const normalized = testPath.replace(/\\/g, '/');
  if (/\.integration(?:\.test)?\.[cm]?[jt]sx?$/.test(normalized)) return INTEGRATION_WEIGHT;
  // Heavy DB-backed lib suites: at UNIT_WEIGHT several collide on one shard
  // (web-test max 81s vs min 36s). Weight them so LPT spreads each onto its
  // own shard instead of packing multiple heavy suites together.
  if (/(?:^|\/)lib\/stripe\//.test(normalized)) return INTEGRATION_WEIGHT;
  if (/(?:^|\/)lib\/auto-routing-analytics\//.test(normalized)) return INTEGRATION_WEIGHT;
  if (/(?:^|\/)lib\/integrations\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)lib\/kilo-pass\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)deletion-queue\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)routers\//.test(normalized)) return ROUTER_WEIGHT;
  if (/(?:^|\/)app\/api\//.test(normalized)) return API_ROUTE_WEIGHT;
  return UNIT_WEIGHT;
}

module.exports = { pathClassWeight };

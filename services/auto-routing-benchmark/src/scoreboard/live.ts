import { getClassifierRouteAccuracy, getLatestRoutingTable } from '../db';
import { computeEngineIdentity } from '../run';
import { ScoreboardRoutingTableSchema, type ScoreboardRoutingTable } from './schema';

/**
 * Loads the live scoreboard input from the canonical database readers: the
 * latest published platform (`efficient`) routing table and the classifier
 * route accuracy derived from the canonical classifier winner.
 */
export async function loadLiveTable(db: D1Database): Promise<{
  table: ScoreboardRoutingTable;
  classifierRouteAccuracy: number | null;
}> {
  const [latest, classifierRouteAccuracy] = await Promise.all([
    getLatestRoutingTable(db, 'efficient'),
    getClassifierRouteAccuracy(db, computeEngineIdentity('classifier')),
  ]);
  if (!latest) throw new Error('No published platform routing table found');
  return {
    table: ScoreboardRoutingTableSchema.parse(latest.table),
    classifierRouteAccuracy,
  };
}

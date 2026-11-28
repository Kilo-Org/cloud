import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readOptionalServerSecret } from '@kilocode/web-shared/lib/server-secret';

/**
 * Every read replica the platform knows. `drizzle.ts` routes reads to the enabled ones and
 * `replication-health.ts` probes them, so both read this one list. The names match the
 * replication health alerts, so an operator can copy a name from an alert into
 * `POSTGRES_REPLICAS_DISABLED`.
 */
const KNOWN_READ_REPLICAS = [
  { name: 'us-west', side: 'us', urlVariable: 'POSTGRES_REPLICA_US_URL' },
  { name: 'eu-central-1', side: 'eu', urlVariable: 'POSTGRES_REPLICA_EU_URL' },
  { name: 'eu-central-2', side: 'eu', urlVariable: 'POSTGRES_REPLICA_EU_URL_2' },
] as const;

export const KNOWN_READ_REPLICA_COUNT = KNOWN_READ_REPLICAS.length;
export const KNOWN_READ_REPLICA_NAMES: readonly string[] = KNOWN_READ_REPLICAS.map(
  replica => replica.name
);

/** A known replica and the secret that holds its URL, before that URL is read. */
export type ReadReplicaSlot = (typeof KNOWN_READ_REPLICAS)[number];

export type ReadReplica = {
  name: string;
  side: 'us' | 'eu';
  url: string;
};

export type ReadReplicaInventory = {
  /** Replicas that have a URL and are not disabled. Reads and health probes use only these. */
  enabled: ReadReplica[];
  /** Known replica names listed in `POSTGRES_REPLICAS_DISABLED`. */
  disabled: string[];
  /** Names in `POSTGRES_REPLICAS_DISABLED` that match no known replica, usually a typo. */
  unknownDisabled: string[];
};

export type ReadReplicaSlots = Omit<ReadReplicaInventory, 'enabled'> & {
  /** Known replicas that are not disabled; each one's URL may still be unset. */
  enabled: ReadReplicaSlot[];
};

/**
 * The replicas `POSTGRES_REPLICAS_DISABLED` leaves on, without reading any replica URL.
 * `POSTGRES_REPLICAS_DISABLED` is a comma-separated list of replica names and is not a secret. A
 * disabled replica keeps its URL, so it can be enabled again by removing its name from the list.
 * This never throws: drizzle.ts calls it at module load, and a typo must not take down every
 * instance.
 */
export function readReplicaSlots(getEnv = getEnvVariable): ReadReplicaSlots {
  const requested = new Set(
    getEnv('POSTGRES_REPLICAS_DISABLED')
      .split(',')
      .map(name => name.trim())
      .filter(Boolean)
  );
  return {
    enabled: KNOWN_READ_REPLICAS.filter(replica => !requested.has(replica.name)),
    disabled: [...requested].filter(name => KNOWN_READ_REPLICA_NAMES.includes(name)),
    unknownDisabled: [...requested].filter(name => !KNOWN_READ_REPLICA_NAMES.includes(name)),
  };
}

function withUrls(slots: ReadReplicaSlots, urls: string[]): ReadReplicaInventory {
  // An unset URL means the replica is not configured, so reads use the primary instead.
  const enabled = slots.enabled.flatMap(({ name, side }, index): ReadReplica[] => {
    const url = urls[index];
    return url ? [{ name, side, url }] : [];
  });
  return { ...slots, enabled };
}

/**
 * Resolves the replica inventory from the environment. Only the environment path of
 * `drizzle.ts` uses this, at module load; everything that runs inside a request reads the URLs
 * with `readReplicaInventoryFromSecrets`.
 */
export function readReplicaInventory(getEnv = getEnvVariable): ReadReplicaInventory {
  const slots = readReplicaSlots(getEnv);
  return withUrls(
    slots,
    slots.enabled.map(slot => getEnv(slot.urlVariable))
  );
}

/**
 * The replica inventory with every URL read through the selected secret read, for a caller inside
 * a request. A URL STS reports missing is unset, as an unset environment variable always was:
 * that replica is simply not configured.
 */
export async function readReplicaInventoryFromSecrets(): Promise<ReadReplicaInventory> {
  const slots = readReplicaSlots();
  const urls = await Promise.all(
    slots.enabled.map(slot => readOptionalServerSecret(slot.urlVariable))
  );
  return withUrls(slots, urls);
}

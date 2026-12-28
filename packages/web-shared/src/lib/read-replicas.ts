import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  readServerSecret,
  serverSecretReadInstalled,
} from '@kilocode/web-shared/lib/server-secret';

/**
 * Every read replica the platform knows. `drizzle.ts` routes reads to the enabled ones and
 * `replication-health.ts` probes them, so both read this one list. The names match the
 * replication health alerts, so an operator can copy a name from an alert into
 * `POSTGRES_REPLICAS_DISABLED`.
 */
const KNOWN_READ_REPLICAS = [
  {
    name: 'us-west',
    side: 'us',
    urlVariable: 'POSTGRES_REPLICA_US_URL',
    supabaseRef: 'nfgbhsncmleckmvzblyn-rr-us-west-1-drobh',
  },
  {
    name: 'eu-central-1',
    side: 'eu',
    urlVariable: 'POSTGRES_REPLICA_EU_URL',
    supabaseRef: 'nfgbhsncmleckmvzblyn-rr-eu-central-1-cdhuu',
  },
  {
    name: 'eu-central-2',
    side: 'eu',
    urlVariable: 'POSTGRES_REPLICA_EU_URL_2',
    supabaseRef: 'nfgbhsncmleckmvzblyn-rr-eu-central-1-zoxpu',
  },
] as const;

export const PRIMARY_SUPABASE_REF = 'nfgbhsncmleckmvzblyn';

export const KNOWN_READ_REPLICA_COUNT = KNOWN_READ_REPLICAS.length;
export const KNOWN_READ_REPLICA_NAMES: readonly string[] = KNOWN_READ_REPLICAS.map(
  replica => replica.name
);

/** Every canonical database target: the primary plus each known read replica. */
export const KNOWN_DATABASE_TARGETS: readonly { database: string; ref: string }[] = [
  { database: 'primary', ref: PRIMARY_SUPABASE_REF },
  ...KNOWN_READ_REPLICAS.map(replica => ({
    database: replica.name,
    ref: replica.supabaseRef,
  })),
];

/**
 * Maps a Supabase project ref to its canonical database label. Known replicas use their
 * inventory name, the primary uses `primary`, and unrecognized `-rr-` refs fall back to
 * `replica-<suffix>` so targeted overrides keep a stable label.
 */
export function databaseLabelFromRef(ref: string): string {
  if (ref === PRIMARY_SUPABASE_REF) return 'primary';
  const known = KNOWN_READ_REPLICAS.find(replica => replica.supabaseRef === ref);
  if (known) return known.name;
  const rrIndex = ref.indexOf('-rr-');
  if (rrIndex === -1) return 'primary';
  return `replica-${ref.slice(rrIndex + 4)}`;
}

/** A known replica and the secret that holds its URL, before that URL is read. */
export type ReadReplicaSlot = {
  name: (typeof KNOWN_READ_REPLICAS)[number]['name'];
  side: (typeof KNOWN_READ_REPLICAS)[number]['side'];
  urlVariable: (typeof KNOWN_READ_REPLICAS)[number]['urlVariable'];
};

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
 * `POSTGRES_REPLICAS_DISABLED` is a comma-separated list of replica names and is not a secret.
 * A disabled replica keeps its URL, so it can be enabled again by removing its name from the
 * list. This never throws: drizzle.ts calls it at module load, and a typo must not take down
 * every instance.
 */
export function readReplicaSlots(getEnv = getEnvVariable): ReadReplicaSlots {
  const requested = new Set(
    getEnv('POSTGRES_REPLICAS_DISABLED')
      .split(',')
      .map(name => name.trim())
      .filter(Boolean)
  );
  return {
    enabled: KNOWN_READ_REPLICAS.filter(replica => !requested.has(replica.name)).map(
      ({ name, side, urlVariable }): ReadReplicaSlot => ({ name, side, urlVariable })
    ),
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
 * One replica's URL through the runtime secret read. An unenrolled name uses the environment,
 * where an unset value means the replica is not configured. Every STS failure rejects.
 */
export async function readReplicaUrlFromSecrets(slot: ReadReplicaSlot): Promise<string> {
  // A deployed runtime installs the read before any request; the build phase installs nothing
  // by design and has no request identity, so it keeps env. An uninstalled deployed reader
  // would silently answer from the environment through the default seam, which only fires on
  // an ordering bug; failing closed keeps an enrolled replica URL from being taken from the
  // environment by accident.
  if (
    process.env.VERCEL === '1' &&
    process.env.NEXT_PHASE !== 'phase-production-build' &&
    !serverSecretReadInstalled()
  ) {
    throw new Error(
      'The server secret read is not installed, so the replica URL source cannot be selected'
    );
  }
  return readServerSecret(slot.urlVariable);
}

/**
 * The replica inventory with every URL read through the selected secret read, for a caller
 * inside a request (replication health). Disabled replicas are never read.
 */
export async function readReplicaInventoryFromSecrets(): Promise<ReadReplicaInventory> {
  const slots = readReplicaSlots();
  const urls = await Promise.all(slots.enabled.map(readReplicaUrlFromSecrets));
  return withUrls(slots, urls);
}

import { CONNECTION_TICKET_MAX_LENGTH } from '@kilocode/session-ingest-contracts';
import { sha256Hex } from './sha256.js';

const encoder = new TextEncoder();

const OBJECT_ID_FORMAT = /^[0-9a-f]{64}$/;
const HEX_FORMAT = /^[0-9a-f]+$/;
const MAC_FORMAT = /^[0-9a-f]{64}$/;
const SECRET_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SUBSCRIPTION_PREFIX = 'subscription.';

/** Warm shard DOs share one object per shard, so tickets are stored under per-secret keys. */
export const CONNECTION_TICKET_KEY_PREFIX = 'ticket:';
export const CONNECTION_TICKET_SHARD_MARKER_KEY = '_shard';
export const CONNECTION_TICKET_SWEEP_BUCKET_MS = 10_000;
export const CONNECTION_TICKET_STORAGE_DELETE_BATCH_SIZE = 128;

export type ParsedConnectionTicket = {
  objectId: string;
  expiresAt: number;
  macHex: string;
  secret: string;
  subscriptionOnly: boolean;
};

export type ConnectionTicketCodecConfig = {
  /** MAC domain base; v1/v2 inputs are prefixed with `${macDomain}:v1` / `${macDomain}:v2`. */
  macDomain: string;
  /** Number of warm named shard objects used to spread minted tickets. */
  shardCount: number;
  /** Whether the wire MAC inputs include the `full`/`subscription` mode segment. */
  modeInMac: boolean;
  /** Whether tickets may carry the `.subscription.<uuid>` capability suffix. */
  subscriptionCapability: boolean;
};

type CreateConnectionTicketNamespace<TId, TStub> = {
  idFromName(name: string): TId;
  get(id: TId): TStub;
};

type ResolveConnectionTicketNamespace<TId, TStub> = {
  idFromString(id: string): TId;
  get(id: TId): TStub;
};

export type ConnectionTicketCodec = {
  signConnectionTicket(
    keySecret: string,
    objectId: string,
    expiresAt: number,
    subscriptionOnly?: boolean
  ): Promise<string>;
  signConnectionTicketV2(
    keySecret: string,
    objectId: string,
    expiresAt: number,
    secret: string,
    subscriptionOnly?: boolean
  ): Promise<string>;
  parseConnectionTicket(ticket: string): ParsedConnectionTicket | null;
  verifyConnectionTicket(keySecret: string, parsed: ParsedConnectionTicket): Promise<boolean>;
  isConnectionTicketFormat(ticket: string): boolean;
  pickConnectionTicketShard(): number;
  createConnectionTicket<TId extends { toString(): string }, TStub>(
    namespace: CreateConnectionTicketNamespace<TId, TStub>,
    signingSecret: string,
    expiresAt: number,
    subscriptionOnly?: boolean
  ): Promise<{ ticket: string; secret: string; getStub: () => TStub }>;
  resolveConnectionTicket<TId, TStub>(
    namespace: ResolveConnectionTicketNamespace<TId, TStub>,
    ticket: string,
    signingSecret: string,
    now?: number
  ): Promise<{ secret: string; subscriptionOnly: boolean; stub: TStub } | null>;
};

export function connectionTicketShardName(index: number): string {
  return `ticket-shard-${index}`;
}

/** Pick a shard uniformly from one CSPRNG byte when 256 divides evenly by the shard count. */
export function pickConnectionTicketShard(shardCount: number): number {
  if (!Number.isInteger(shardCount) || shardCount <= 0 || 256 % shardCount !== 0) {
    throw new RangeError('Connection ticket shard count must divide 256 evenly');
  }
  const byte = crypto.getRandomValues(new Uint8Array(1))[0] ?? 0;
  return byte % shardCount;
}

export async function hashedStorageKey(prefix: string, secret: string): Promise<string> {
  return `${prefix}${await sha256Hex(secret)}`;
}

export async function connectionTicketStorageKey(secret: string): Promise<string> {
  return hashedStorageKey(CONNECTION_TICKET_KEY_PREFIX, secret);
}

/** Bucket shard expiry sweeps into 10s windows so many tickets share one alarm wake. */
export function connectionTicketSweepTarget(expiresAt: number): number {
  return (
    Math.ceil(expiresAt / CONNECTION_TICKET_SWEEP_BUCKET_MS) * CONNECTION_TICKET_SWEEP_BUCKET_MS
  );
}

export interface ConnectionTicketStorage {
  delete(keys: string[]): Promise<unknown>;
}

/** Delete storage keys in bounded batches to stay under Durable Object limits. */
export async function deleteConnectionTicketStorageKeysInBatches(
  storage: ConnectionTicketStorage,
  keys: string[]
): Promise<void> {
  for (let index = 0; index < keys.length; index += CONNECTION_TICKET_STORAGE_DELETE_BATCH_SIZE) {
    await storage.delete(keys.slice(index, index + CONNECTION_TICKET_STORAGE_DELETE_BATCH_SIZE));
  }
}

function modeSegment(subscriptionOnly: boolean): string {
  return subscriptionOnly ? 'subscription' : 'full';
}

function isValidTicketSecret(
  secret: string,
  subscriptionOnly: boolean,
  subscriptionCapability: boolean
): boolean {
  if (subscriptionOnly) {
    return (
      subscriptionCapability &&
      secret.startsWith(SUBSCRIPTION_PREFIX) &&
      SECRET_FORMAT.test(secret.slice(SUBSCRIPTION_PREFIX.length))
    );
  }
  return SECRET_FORMAT.test(secret);
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(value);
  const bytes = new Uint8Array(encoded.length);
  bytes.set(encoded);
  return bytes;
}

function importMacKey(secret: string): Promise<CryptoKey> {
  if (secret === '') return Promise.reject(new Error('Connection ticket signing secret is empty'));
  return crypto.subtle.importKey(
    'raw',
    encodeUtf8(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function toHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function createConnectionTicketCodec(
  config: ConnectionTicketCodecConfig
): ConnectionTicketCodec {
  const macInput = (
    objectId: string,
    expiresAt: number,
    subscriptionOnly: boolean
  ): Uint8Array<ArrayBuffer> => {
    const mode = config.modeInMac ? `\0${modeSegment(subscriptionOnly)}` : '';
    return encodeUtf8(`${config.macDomain}:v1\0${objectId}\0${expiresAt.toString(16)}${mode}`);
  };

  const macInputV2 = (
    objectId: string,
    expiresAt: number,
    subscriptionOnly: boolean,
    secret: string
  ): Uint8Array<ArrayBuffer> => {
    const mode = config.modeInMac ? `\0${modeSegment(subscriptionOnly)}` : '';
    return encodeUtf8(
      `${config.macDomain}:v2\0${objectId}\0${expiresAt.toString(16)}${mode}\0${secret}`
    );
  };

  const signConnectionTicket = async (
    keySecret: string,
    objectId: string,
    expiresAt: number,
    subscriptionOnly = false
  ): Promise<string> => {
    if (
      !OBJECT_ID_FORMAT.test(objectId) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= 0 ||
      (subscriptionOnly && !config.subscriptionCapability)
    ) {
      throw new TypeError('Invalid connection ticket prefix input');
    }
    const key = await importMacKey(keySecret);
    const signature = await crypto.subtle.sign(
      'HMAC',
      key,
      macInput(objectId, expiresAt, subscriptionOnly)
    );
    return `${objectId}_${expiresAt.toString(16)}_${toHex(new Uint8Array(signature))}`;
  };

  const signConnectionTicketV2 = async (
    keySecret: string,
    objectId: string,
    expiresAt: number,
    secret: string,
    subscriptionOnly = false
  ): Promise<string> => {
    if (
      !OBJECT_ID_FORMAT.test(objectId) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= 0 ||
      secret === '' ||
      (subscriptionOnly && !config.subscriptionCapability) ||
      !isValidTicketSecret(secret, subscriptionOnly, config.subscriptionCapability)
    ) {
      throw new TypeError('Invalid connection ticket prefix input');
    }
    const key = await importMacKey(keySecret);
    const signature = await crypto.subtle.sign(
      'HMAC',
      key,
      macInputV2(objectId, expiresAt, subscriptionOnly, secret)
    );
    return `${objectId}_${expiresAt.toString(16)}_${toHex(new Uint8Array(signature))}`;
  };

  const parseConnectionTicket = (ticket: string): ParsedConnectionTicket | null => {
    if (ticket.length > CONNECTION_TICKET_MAX_LENGTH) return null;
    const parts = ticket.split('.');
    if (parts.length < 2 || parts.length > 3) return null;
    const [prefix, first, third] = parts;
    if (!prefix || !first) return null;

    let secret: string;
    let subscriptionOnly: boolean;
    if (parts.length === 2) {
      if (!SECRET_FORMAT.test(first)) return null;
      secret = first;
      subscriptionOnly = false;
    } else {
      if (
        !config.subscriptionCapability ||
        first !== 'subscription' ||
        !third ||
        !SECRET_FORMAT.test(third)
      ) {
        return null;
      }
      secret = `${SUBSCRIPTION_PREFIX}${third}`;
      subscriptionOnly = true;
    }

    const fields = prefix.split('_');
    if (fields.length !== 3) return null;
    const [objectId, expiresHex, macHex] = fields;
    if (!objectId || !expiresHex || !macHex) return null;
    if (!OBJECT_ID_FORMAT.test(objectId)) return null;
    if (!HEX_FORMAT.test(expiresHex) || !MAC_FORMAT.test(macHex)) return null;
    const expiresAt = Number.parseInt(expiresHex, 16);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;
    if (expiresAt.toString(16) !== expiresHex) return null;

    return { objectId, expiresAt, macHex, secret, subscriptionOnly };
  };

  const verifyConnectionTicket = async (
    keySecret: string,
    parsed: ParsedConnectionTicket
  ): Promise<boolean> => {
    if (keySecret === '') return false;
    const key = await importMacKey(keySecret);
    const macBytes = fromHex(parsed.macHex);
    if (
      await crypto.subtle.verify(
        'HMAC',
        key,
        macBytes,
        macInputV2(parsed.objectId, parsed.expiresAt, parsed.subscriptionOnly, parsed.secret)
      )
    ) {
      return true;
    }
    return crypto.subtle.verify(
      'HMAC',
      key,
      macBytes,
      macInput(parsed.objectId, parsed.expiresAt, parsed.subscriptionOnly)
    );
  };

  const pickShard = (): number => pickConnectionTicketShard(config.shardCount);

  return {
    signConnectionTicket,
    signConnectionTicketV2,
    parseConnectionTicket,
    verifyConnectionTicket,
    isConnectionTicketFormat: ticket => parseConnectionTicket(ticket) !== null,
    pickConnectionTicketShard: pickShard,
    async createConnectionTicket<TId extends { toString(): string }, TStub>(
      namespace: CreateConnectionTicketNamespace<TId, TStub>,
      signingSecret: string,
      expiresAt: number,
      subscriptionOnly = false
    ) {
      if (signingSecret === '') throw new Error('Connection ticket signing secret is empty');
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
        throw new TypeError('Invalid connection ticket expiry');
      }
      const shard = pickShard();
      const id = namespace.idFromName(connectionTicketShardName(shard));
      const random = crypto.randomUUID();
      const secret = subscriptionOnly ? `${SUBSCRIPTION_PREFIX}${random}` : random;
      const prefix = await signConnectionTicketV2(
        signingSecret,
        id.toString(),
        expiresAt,
        secret,
        subscriptionOnly
      );
      return {
        ticket: `${prefix}.${secret}`,
        secret,
        getStub: () => namespace.get(id),
      };
    },
    async resolveConnectionTicket<TId, TStub>(
      namespace: ResolveConnectionTicketNamespace<TId, TStub>,
      ticket: string,
      signingSecret: string,
      now = Date.now()
    ) {
      const parsed = parseConnectionTicket(ticket);
      if (!parsed || parsed.expiresAt <= now) return null;
      if (!(await verifyConnectionTicket(signingSecret, parsed))) return null;
      let id: TId;
      try {
        id = namespace.idFromString(parsed.objectId);
      } catch {
        return null;
      }
      return {
        secret: parsed.secret,
        subscriptionOnly: parsed.subscriptionOnly,
        stub: namespace.get(id),
      };
    },
  };
}

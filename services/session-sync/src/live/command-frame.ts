import { encodeLiveEnvelopeWithBody } from '@kilocode/session-ingest-contracts';

import { LIVE_LIMITS } from './protocol';

export type CommandFrameRow = {
  commandID: string;
  from: string;
  type: string;
  payload: string;
  expiresAt: number;
  liveOnly: boolean;
  createdAt: number;
};

export type CommandFrameBody = {
  readonly body: string;
  /** UTF-8 byte length of the full frame encoded at the maximum safe sequence. */
  readonly bytes: number;
};

const encoder = new TextEncoder();

function encodeFrame(
  row: Pick<CommandFrameRow, 'from' | 'type' | 'createdAt'>,
  body: string,
  seq: number
): string {
  return encodeLiveEnvelopeWithBody(
    {
      channel: 'commands',
      seq,
      from: row.from,
      at: row.createdAt,
      type: row.type,
    },
    body
  );
}

/**
 * Builds the immutable command body and its worst-case wire byte length. Key order and value
 * encoding match the historical object form exactly, which `command-frame.test.ts` pins.
 */
export function commandFrameBody(row: CommandFrameRow): CommandFrameBody {
  const body =
    '{"commandID":' +
    JSON.stringify(row.commandID) +
    ',"payload":' +
    row.payload +
    ',"expiresAt":' +
    JSON.stringify(new Date(row.expiresAt).toISOString()) +
    ',"liveOnly":' +
    (row.liveOnly ? 'true' : 'false') +
    '}';
  const bytes = encoder.encode(encodeFrame(row, body, Number.MAX_SAFE_INTEGER)).byteLength;
  return { body, bytes };
}

/** Encodes one command frame from an already-built body at the current sequence. */
export function commandFrameFromBody(
  row: Pick<CommandFrameRow, 'from' | 'type' | 'createdAt'>,
  body: string,
  seq: number
): string {
  return encodeFrame(row, body, seq);
}

/**
 * Encodes one command frame. The stored payload text is immutable, so it is spliced into the
 * envelope verbatim: repeat sends parse, validate and re-serialize nothing.
 */
export function commandFrame(row: CommandFrameRow, seq: number): string {
  return commandFrameFromBody(row, commandFrameBody(row).body, seq);
}

type CachedCommandFrame = {
  readonly frame: CommandFrameBody;
  readonly expiresAt: number;
};

/**
 * Bounded cache of immutable command frame bodies for one relay. Entries are keyed by command ID,
 * expire at the command mailbox deadline, and are evicted oldest-first once the relay mailbox cap
 * is reached. Callers explicitly invalidate entries when commands leave the mailbox.
 */
export class CommandFrameCache {
  private readonly entries = new Map<string, CachedCommandFrame>();

  constructor(private readonly maxEntries: number = LIVE_LIMITS.mailboxItems) {}

  get size(): number {
    return this.entries.size;
  }

  get(row: CommandFrameRow, now: number = Date.now()): CommandFrameBody {
    const commandID = row.commandID;
    const cached = this.entries.get(commandID);
    if (cached !== undefined) {
      if (now < cached.expiresAt) return cached.frame;
      this.entries.delete(commandID);
    }
    const frame = commandFrameBody(row);
    const expiresAt = row.expiresAt;
    if (now < expiresAt) this.store(commandID, frame, expiresAt);
    return frame;
  }

  set(
    row: Pick<CommandFrameRow, 'commandID' | 'expiresAt'>,
    frame: CommandFrameBody,
    now: number = Date.now()
  ): void {
    if (row.expiresAt <= now) {
      this.entries.delete(row.commandID);
      return;
    }
    this.store(row.commandID, frame, row.expiresAt);
  }

  delete(commandID: string): void {
    this.entries.delete(commandID);
  }

  clear(): void {
    this.entries.clear();
  }

  private store(commandID: string, frame: CommandFrameBody, expiresAt: number): void {
    this.entries.delete(commandID);
    if (this.maxEntries <= 0) return;
    this.entries.set(commandID, { frame, expiresAt });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

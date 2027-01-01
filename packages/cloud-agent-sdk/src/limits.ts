/**
 * Maximum prompt length (in characters) accepted by the cloud agent.
 *
 * Re-exported from `@kilocode/app-shared/cloud-agent` so the client SDK, the
 * worktree review serializer, and the worker schema share one source of truth.
 */
export { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/app-shared/cloud-agent';

/**
 * Longest single preparation step-output delta accepted on the wire, in
 * characters. `schemas.ts` enforces it, so a client that composes or displays a
 * step-output payload uses the same ceiling.
 */
export const PREPARATION_OUTPUT_MAX_LENGTH = 65_536;

/**
 * Most recent step-output bytes retained per preparation step. Both the client
 * SDK schemas and the worker preparation history keep the last 65,536 UTF-8
 * bytes of a running setup command.
 */
export const PREPARATION_OUTPUT_TAIL_MAX_BYTES = 65_536;

/**
 * Largest accepted preparation snapshot capture time, as an integer Unix epoch
 * millisecond timestamp. Shared by the SDK schemas and worker preparation
 * history so both reject larger values before storage.
 */
export const PREPARATION_SNAPSHOT_TIMESTAMP_MAX = 8_640_000_000_000_000;

/**
 * Retained live-transport work a native session keeps while it awaits parsing and replay, in
 * UTF-16 bytes. Model discovery shares the same ceiling so one catalog read cannot exceed the
 * work one live session would retain.
 */
export const NATIVE_SYNC_RETAINED_WORK_BYTES = 4 * 1024 * 1024;

/** Retained live frames a native session keeps; model discovery shares the same frame budget. */
export const NATIVE_SYNC_RETAINED_WORK_FRAMES = 1024;

/**
 * Estimated retained memory a native snapshot reader may hold for settled attachment bodies and
 * entity JSON values, counting retained strings and parsed object graphs. Blobs are content
 * addressed, so a retained body can answer any later read of the same hash; the cache evicts the
 * oldest entries to stay inside this bound. A retained attachment costs about 2.67 times its raw
 * size, so this budget holds one maximum-size blob (the service caps one at 8 MiB) with room to
 * spare.
 */
export const NATIVE_SNAPSHOT_BLOB_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * Longest an entry in the native snapshot blob cache may sit idle before it is treated as expired.
 * Hits refresh the deadline; expired entries are dropped lazily by the next cache lookup or write,
 * or immediately for one session when its connection closes.
 */
export const NATIVE_SNAPSHOT_BLOB_CACHE_TTL_MS = 10 * 60 * 1000;

/** Largest JSON body one native sync exchange accepts. The service caps one blob at 8 MiB. */
export const NATIVE_SYNC_JSON_MAX_BYTES = 16 * 1024 * 1024;

/** Largest error body one native sync exchange reads for its error code. */
export const NATIVE_SYNC_ERROR_MAX_BYTES = 64 * 1024;

/** Retained memory of the published live-event ring, in UTF-16 bytes of the raw frames. */
export const NATIVE_SYNC_EVENT_RING_BYTES = 4 * 1024 * 1024;

/**
 * Commands whose status a native session keeps. Past this the oldest settled ones leave; a
 * command still in flight never does.
 */
export const NATIVE_SYNC_TRACKED_COMMANDS = 256;

/**
 * Distinct attachment bodies one native snapshot downloads, by count and raw size. The newest
 * attachments are kept, and the rest are reported unavailable.
 */
export const NATIVE_SNAPSHOT_ASSET_MAX_COUNT = 1024;
export const NATIVE_SNAPSHOT_ASSET_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Bounds on what live frames may accumulate, in characters: one content part, one message, and
 * the whole transcript, which drops its oldest messages first. The last two count what live
 * frames added, not what a snapshot loaded.
 */
export const NATIVE_PART_TEXT_MAX_LENGTH = 2 * 1024 * 1024;
export const NATIVE_MESSAGE_CONTENT_MAX_LENGTH = 16 * 1024 * 1024;
export const NATIVE_TRANSCRIPT_MAX_LENGTH = 64 * 1024 * 1024;

/** Content parts one message may gain from live events. */
export const NATIVE_MESSAGE_MAX_PARTS = 4096;

/** Largest inbound WebSocket text frame, in characters, that is parsed. */
export const INBOUND_FRAME_MAX_LENGTH = 16 * 1024 * 1024;

/**
 * Longest the CLI live transport waits for one snapshot page read before it
 * stops gating live delivery on it. Matches the per-request deadline the native
 * snapshot reader already applies, so a stalled store degrades the same way on
 * both transports.
 */
export const CLI_SNAPSHOT_REPLAY_DEADLINE_MS = 15_000;

/**
 * Live CLI events the transport holds while one snapshot page read is
 * outstanding. A read that lets the buffer reach this size is stalled, so the
 * transport releases it instead of growing without bound.
 */
export const CLI_SNAPSHOT_BUFFER_MAX_EVENTS = 1024;

// Snapshot reads run beside the live socket: a failed read costs the transcript
// replay, never the live connection, so it is reported once and retried with a
// short bounded backoff (500 ms, 1 s, 2 s) that stays well inside a
// user-noticeable wait.
export const SNAPSHOT_READ_MAX_RETRIES = 3;
export const SNAPSHOT_READ_BASE_DELAY_MS = 500;

/**
 * Longest one native sync HTTP exchange may take, covering both the response and its body.
 * Matches the per-request deadline the native snapshot reader applies, so a stalled store
 * fails the same way on every path.
 */
export const NATIVE_SYNC_REQUEST_DEADLINE_MS = 15_000;

/**
 * Longest any one ticket mint may take end to end, covering the credential lookup and the grant
 * exchange before the ticket POST rather than only the POST itself. Each hop has its own request
 * deadline, yet three slow hops would still sum to a connect that outlives any of them; one total
 * bound makes the first failure reach the reconnect backoff in a single hop's time.
 */
export const NATIVE_SYNC_TICKET_MINT_DEADLINE_MS = 15_000;

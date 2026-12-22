import { createUsageId } from '@kilocode/worker-utils/usage-id';
import {
  getDeferredRedisClient,
  getRedisClient,
  type RedisClient,
} from '@kilocode/web-shared/lib/redis';
import { enkryptCreditReservationRedisKey } from '@kilocode/web-shared/lib/redis-keys';

/** An organization must have at least this available balance to start an Enkrypt scan. */
export const ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS = 1_000;

/** Low-balance organizations synchronize reservations atomically through Redis. */
export const ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS = 1_000_000;

/**
 * The conservative credit hold for one Enkrypt call. Completed calls reconcile it to their reported
 * cost; a call that reports no cost keeps it as unbilled spend through the risk window.
 */
export const ENKRYPT_CALL_RESERVATION_MICRODOLLARS = 1_000;

/** Outbound Enkrypt calls one request may start across all of its scans. */
export const ENKRYPT_MAX_CALLS_PER_REQUEST = 100;

/** How long an in-flight call hold survives a crashed gateway. */
const HOLD_TTL_MS = 5 * 60 * 1000;

/**
 * How long completed, not-yet-confirmed Enkrypt spend is held conservatively. Billing settlements
 * remove it sooner; a missing usage write releases it after this bounded window.
 */
const RISK_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Tombstones stop an older pending replay from resurrecting a released or settled reservation.
 * They are bounded so the organization hash can expire.
 */
const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

/** Empty organization ledgers are dropped from memory after this idle time. */
const METADATA_TTL_MS = 24 * 60 * 60 * 1000;

/** How often idle organization ledgers are pruned from memory. */
const LOCAL_LEDGER_SWEEP_INTERVAL_MS = 60 * 1000;

/** Ledgers retain at most this many closed-hold or terminal markers per organization. */
const MAX_LOCAL_MARKERS = 2048;

/** Pending Redis replays are bounded so a long outage cannot grow command arguments forever. */
const MAX_PENDING_ENTRIES = 4096;

/** How many previous remote ledger epochs an organization remembers when its key is recreated. */
const MAX_RETIRED_EPOCHS = 16;

/** Retries for a fallback settlement whose first deferred write did not reach Redis. */
const SETTLEMENT_SYNC_ATTEMPTS = 3;

/** Base delay between deferred settlement retries. */
const SETTLEMENT_SYNC_RETRY_MS = 25;

/**
 * Applies pending local updates, folds in the payer's observed high-water usage, and performs one
 * ledger operation. Each reservation id moves through a small lifecycle:
 *
 * - `h:<id>` / `hx:<id>`: an in-flight hold amount and its fixed expiry.
 * - `c:<id>`: the hold closed (reconciled), so an older pending hold replay cannot reopen it.
 * - `u:<id>` / `ux:<id>`: completed spend awaiting confirmed billing, with its fixed expiry.
 * - `s:<id>` / `sx:<id>`: the billing writer's settlement watermark (the payer's used total after
 *   the Enkrypt debit committed) and its expiry. The unbilled spend retires only when an observed
 *   payer snapshot reaches that watermark, so unrelated charges never retire Enkrypt spend and
 *   lagging replicas never drop it early.
 * - `d:<id>`: terminal tombstone for released, zero-cost, or settled reservations.
 *
 * Every entry carries its own expiry; retries replay the same expiry and never extend it.
 */
const LEDGER_SCRIPT = `
local key = KEYS[1]
local payerUsed = tonumber(ARGV[1])
local totalAcquired = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local holdTtl = tonumber(ARGV[4])
local riskTtl = tonumber(ARGV[5])
local usedHint = tonumber(ARGV[6])
local totalHint = tonumber(ARGV[7])
local op = ARGV[8]
local id = ARGV[9]
local amount = tonumber(ARGV[10])
local required = tonumber(ARGV[11])
local settleCharged = tonumber(ARGV[12])
local pendingCount = tonumber(ARGV[13])
local clientEpoch = ARGV[14 + 2 * pendingCount]
local maxMarkers = 2048
local trimMarkersTo = 1024
local used = 0
local total = 0

local function numField(field)
  local raw = redis.call('HGET', key, field)
  if not raw then
    return nil
  end
  return tonumber(raw)
end

local function liveTombstone(field)
  local expiry = numField(field)
  if not expiry then
    return false
  end
  return expiry > now
end

local function liveSettlement(reservationId)
  local expiry = numField('sx:' .. reservationId)
  if not expiry or expiry <= now then
    return false
  end
  return redis.call('HEXISTS', key, 's:' .. reservationId) == 1
end

local epoch = redis.call('HGET', key, 'epoch')
if not epoch then
  epoch = clientEpoch
  redis.call('HSET', key, 'epoch', epoch)
end

local held = tonumber(redis.call('HGET', key, 'held'))
local unbilled = tonumber(redis.call('HGET', key, 'unbilled'))
local markers = tonumber(redis.call('HGET', key, 'markers'))
local counterVer = tonumber(redis.call('HGET', key, 'counterVer'))
if not held or not unbilled or not markers or counterVer ~= numField('ver') then
  held = 0
  unbilled = 0
  markers = 0
  local existing = redis.call('HKEYS', key)
  for index = 1, #existing do
    local field = existing[index]
    local prefix2 = string.sub(field, 1, 2)
    if prefix2 == 'h:' then
      held = held + (tonumber(redis.call('HGET', key, field)) or 0)
    elseif prefix2 == 'u:' then
      unbilled = unbilled + (tonumber(redis.call('HGET', key, field)) or 0)
    elseif prefix2 == 'c:' or prefix2 == 'd:' then
      markers = markers + 1
    end
  end
end

local function removeHold(reservationId)
  local field = 'h:' .. reservationId
  local raw = redis.call('HGET', key, field)
  if raw then
    held = held - (tonumber(raw) or 0)
    redis.call('HDEL', key, field)
  end
  redis.call('HDEL', key, 'hx:' .. reservationId)
end

local function setHold(reservationId, rawValue)
  local field = 'h:' .. reservationId
  local value = tonumber(rawValue) or 0
  local raw = redis.call('HGET', key, field)
  if raw then
    held = held - (tonumber(raw) or 0)
  end
  held = held + value
  redis.call('HSET', key, field, rawValue)
end

local function removeUnbilled(reservationId)
  local field = 'u:' .. reservationId
  local raw = redis.call('HGET', key, field)
  if raw then
    unbilled = unbilled - (tonumber(raw) or 0)
    redis.call('HDEL', key, field)
  end
  redis.call('HDEL', key, 'ux:' .. reservationId)
end

local function setUnbilled(reservationId, rawValue)
  local field = 'u:' .. reservationId
  local value = tonumber(rawValue) or 0
  local raw = redis.call('HGET', key, field)
  if raw then
    unbilled = unbilled - (tonumber(raw) or 0)
  end
  unbilled = unbilled + value
  redis.call('HSET', key, field, rawValue)
end

local function setMarkerField(field, value)
  local existed = redis.call('HEXISTS', key, field)
  redis.call('HSET', key, field, value)
  if existed ~= 1 then
    markers = markers + 1
  end
end

local function setTombstone(field)
  local expiry = numField(field)
  if expiry and expiry > now then
    return
  end
  local existed = redis.call('HEXISTS', key, field)
  redis.call('HSET', key, field, tostring(now + riskTtl))
  if existed ~= 1 then
    markers = markers + 1
  end
end

local function deleteReservation(reservationId)
  removeHold(reservationId)
  removeUnbilled(reservationId)
  redis.call('HDEL', key, 's:' .. reservationId)
  redis.call('HDEL', key, 'sx:' .. reservationId)
end

local function resolveSettlements()
  local fields = redis.call('HKEYS', key)
  for index = 1, #fields do
    local field = fields[index]
    if string.sub(field, 1, 2) == 's:' then
      local reservationId = string.sub(field, 3)
      local watermark = tonumber(redis.call('HGET', key, field)) or 0
      if watermark <= 0 or used >= watermark then
        deleteReservation(reservationId)
        setTombstone('d:' .. reservationId)
      end
    end
  end
end

used = payerUsed
local storedUsed = numField('used')
if storedUsed and storedUsed > used then
  used = storedUsed
end
if usedHint and usedHint > used then
  used = usedHint
end

total = totalAcquired
local storedTotal = numField('total')
if storedTotal and storedTotal > total then
  total = storedTotal
end
if totalHint and totalHint > total then
  total = totalHint
end

-- Terminal and hold-closed markers first, so an older pending replay cannot resurrect an entry.
for index = 0, pendingCount - 1 do
  local field = ARGV[14 + 2 * index]
  local value = ARGV[15 + 2 * index]
  if value ~= '' and string.sub(field, 1, 2) == 'd:' then
    local reservationId = string.sub(field, 3)
    deleteReservation(reservationId)
    setTombstone(field)
  end
end
for index = 0, pendingCount - 1 do
  local field = ARGV[14 + 2 * index]
  local value = ARGV[15 + 2 * index]
  if value ~= '' and string.sub(field, 1, 2) == 'c:' then
    local reservationId = string.sub(field, 3)
    removeHold(reservationId)
    local expiry = numField(field)
    if not expiry or expiry <= now then
      setMarkerField(field, value)
    end
  end
end

-- Settlement markers next, then retire any whose watermark the observed usage has reached.
for index = 0, pendingCount - 1 do
  local field = ARGV[14 + 2 * index]
  local value = ARGV[15 + 2 * index]
  if string.sub(field, 1, 2) == 's:' then
    if value == '' then
      redis.call('HDEL', key, field)
    else
      local watermark = tonumber(value) or 0
      if watermark <= 0 then
        local reservationId = string.sub(field, 3)
        deleteReservation(reservationId)
        setTombstone('d:' .. reservationId)
      else
        redis.call('HSET', key, field, value)
      end
    end
  elseif string.sub(field, 1, 3) == 'sx:' then
    if value == '' then
      redis.call('HDEL', key, field)
    else
      redis.call('HSET', key, field, value)
    end
  end
end
resolveSettlements()

-- Remaining pending entries: apply deletions and additions that are not blocked by a marker.
for index = 0, pendingCount - 1 do
  local field = ARGV[14 + 2 * index]
  local value = ARGV[15 + 2 * index]
  local prefix2 = string.sub(field, 1, 2)
  local prefix3 = string.sub(field, 1, 3)
  if prefix2 == 'h:' then
    local reservationId = string.sub(field, 3)
    if value == '' then
      removeHold(reservationId)
    elseif not liveTombstone('d:' .. reservationId) and not liveTombstone('c:' .. reservationId) and not liveSettlement(reservationId) then
      setHold(reservationId, value)
    end
  elseif prefix3 == 'hx:' then
    local reservationId = string.sub(field, 4)
    if value == '' then
      redis.call('HDEL', key, field)
    elseif redis.call('HEXISTS', key, 'h:' .. reservationId) == 1 then
      redis.call('HSET', key, field, value)
    end
  elseif prefix2 == 'u:' then
    local reservationId = string.sub(field, 3)
    if value == '' then
      removeUnbilled(reservationId)
    elseif not liveTombstone('d:' .. reservationId) then
      setUnbilled(reservationId, value)
    end
  elseif prefix3 == 'ux:' then
    local reservationId = string.sub(field, 4)
    if value == '' then
      redis.call('HDEL', key, field)
    elseif redis.call('HEXISTS', key, 'u:' .. reservationId) == 1 then
      redis.call('HSET', key, field, value)
    end
  end
end

-- Prune expired entries and expired markers so retries cannot extend any reservation's life.
local function pruneExpired()
  local fields = redis.call('HKEYS', key)
  for index = 1, #fields do
    local field = fields[index]
    local prefix2 = string.sub(field, 1, 2)
    if prefix2 == 'h:' then
      local reservationId = string.sub(field, 3)
      local expiry = numField('hx:' .. reservationId)
      if not expiry or expiry <= now then
        removeHold(reservationId)
        setTombstone('d:' .. reservationId)
      end
    elseif prefix2 == 'u:' then
      local reservationId = string.sub(field, 3)
      local expiry = numField('ux:' .. reservationId)
      if not expiry or expiry <= now then
        removeUnbilled(reservationId)
        setTombstone('d:' .. reservationId)
      end
    elseif prefix2 == 's:' then
      local reservationId = string.sub(field, 3)
      local expiry = numField('sx:' .. reservationId)
      if not expiry or expiry <= now then
        redis.call('HDEL', key, field)
        redis.call('HDEL', key, 'sx:' .. reservationId)
      end
    elseif prefix2 == 'c:' or prefix2 == 'd:' then
      local expiry = tonumber(redis.call('HGET', key, field)) or 0
      if expiry <= now then
        redis.call('HDEL', key, field)
        markers = markers - 1
      end
    end
  end
end
pruneExpired()

local refused = false
if op == 'reserve' then
  local reservationId = id
  if liveTombstone('d:' .. reservationId) or liveTombstone('c:' .. reservationId) or liveSettlement(reservationId) then
    refused = true
  elseif redis.call('HEXISTS', key, 'h:' .. reservationId) == 0 then
    local available = total - (used + held + unbilled)
    if available < required or available < amount then
      refused = true
    else
      setHold(reservationId, tostring(amount))
      redis.call('HSET', key, 'hx:' .. reservationId, tostring(now + holdTtl))
    end
  end
elseif op == 'release' then
  deleteReservation(id)
  setTombstone('d:' .. id)
elseif op == 'reconcile' then
  removeHold(id)
  if amount <= 0 then
    deleteReservation(id)
    setTombstone('d:' .. id)
  elseif liveTombstone('d:' .. id) then
    -- Already settled; keep the terminal marker.
  else
    if not liveTombstone('c:' .. id) then
      setMarkerField('c:' .. id, tostring(now + riskTtl))
    end
    if redis.call('HEXISTS', key, 'u:' .. id) == 0 then
      setUnbilled(id, tostring(amount))
      redis.call('HSET', key, 'ux:' .. id, tostring(now + riskTtl))
    else
      local existingAmount = numField('u:' .. id)
      if not existingAmount or existingAmount < amount then
        setUnbilled(id, tostring(amount))
      end
      local expiry = numField('ux:' .. id)
      if not expiry or expiry <= now then
        redis.call('HSET', key, 'ux:' .. id, tostring(now + riskTtl))
      end
    end
    resolveSettlements()
  end
elseif op == 'settle' then
  if settleCharged <= 0 then
    deleteReservation(id)
    setTombstone('d:' .. id)
  else
    if (not liveTombstone('d:' .. id)) and amount > 0 then
      redis.call('HSET', key, 's:' .. id, tostring(amount))
      local expiry = numField('sx:' .. id)
      if not expiry or expiry <= now then
        redis.call('HSET', key, 'sx:' .. id, tostring(now + riskTtl))
      end
      if redis.call('HEXISTS', key, 'u:' .. id) == 0 then
        setUnbilled(id, tostring(settleCharged))
        redis.call('HSET', key, 'ux:' .. id, tostring(now + riskTtl))
      else
        local existingAmount = numField('u:' .. id)
        if not existingAmount or existingAmount < settleCharged then
          setUnbilled(id, tostring(settleCharged))
        end
      end
      removeHold(id)
      resolveSettlements()
    end
  end
end

if markers > maxMarkers then
  local markerFields = redis.call('HKEYS', key)
  for index = 1, #markerFields do
    if markers > trimMarkersTo then
      local field = markerFields[index]
      local prefix2 = string.sub(field, 1, 2)
      if prefix2 == 'c:' or prefix2 == 'd:' then
        redis.call('HDEL', key, field)
        markers = markers - 1
      end
    end
  end
end

local available = total - (used + held + unbilled)
if available < 0 then
  available = 0
end

local version = (numField('ver') or 0) + 1
redis.call('HSET', key, 'used', tostring(used), 'total', tostring(total), 'ver', tostring(version), 'held', tostring(held), 'unbilled', tostring(unbilled), 'markers', tostring(markers), 'counterVer', tostring(version))

local result = {
  refused and 'refused' or 'ok',
  tostring(version),
  tostring(used),
  tostring(total),
  tostring(available),
  epoch,
}
local all = redis.call('HGETALL', key)
local maxExpiry = 0
for index = 1, #all, 2 do
  local field = all[index]
  local value = all[index + 1]
  local prefix2 = string.sub(field, 1, 2)
  local prefix3 = string.sub(field, 1, 3)
  if prefix3 == 'hx:' or prefix3 == 'ux:' or prefix3 == 'sx:' then
    local expiry = tonumber(value) or 0
    if expiry > maxExpiry then
      maxExpiry = expiry
    end
    result[#result + 1] = field .. '=' .. value
  elseif prefix2 == 'c:' or prefix2 == 'd:' then
    local expiry = tonumber(value) or 0
    if expiry > maxExpiry then
      maxExpiry = expiry
    end
    result[#result + 1] = field .. '=' .. value
  elseif prefix2 == 'h:' or prefix2 == 'u:' or prefix2 == 's:' then
    result[#result + 1] = field .. '=' .. value
  end
end
if maxExpiry <= now then
  maxExpiry = now + riskTtl
end
redis.call('PEXPIREAT', key, tostring(maxExpiry))
return table.concat(result, '|')
`;

export type EnkryptCreditPayer = {
  totalMicrodollarsAcquired: number;
  microdollarsUsed: number;
};

type PendingValue = string | null;
type StoredEntry = { amount: number; expiresAt: number };
type StoredSettlement = { watermark: number; expiresAt: number };

type LocalLedgerEntry = {
  used: number;
  total: number;
  observed: boolean;
  version: number;
  epoch: string | null;
  retiredEpochs: Set<string>;
  atomic: boolean;
  touchedAt: number;
  holds: Map<string, StoredEntry>;
  unbilled: Map<string, StoredEntry>;
  settlements: Map<string, StoredSettlement>;
  closedHolds: Map<string, number>;
  tombstones: Map<string, number>;
  pending: Map<string, PendingValue>;
};

type LedgerSnapshot = {
  refused: boolean;
  version: number;
  used: number;
  total: number;
  available: number;
  epoch: string;
  holds: Map<string, StoredEntry>;
  unbilled: Map<string, StoredEntry>;
  settlements: Map<string, StoredSettlement>;
  closedHolds: Map<string, number>;
  tombstones: Map<string, number>;
};

type SendSnapshot = Map<string, PendingValue>;

const localLedgers = new Map<string, LocalLedgerEntry>();
const deferredSettlementSyncs = new Map<string, Promise<void>>();
let lastLocalLedgerSweepAt = 0;

/** Clears in-memory fallback ledgers; intended for tests. */
export function resetEnkryptCreditLedgers(): void {
  localLedgers.clear();
  deferredSettlementSyncs.clear();
  lastLocalLedgerSweepAt = 0;
}

function newLedgerEntry(now: number): LocalLedgerEntry {
  return {
    used: 0,
    total: 0,
    observed: false,
    version: 0,
    epoch: null,
    retiredEpochs: new Set(),
    atomic: false,
    touchedAt: now,
    holds: new Map(),
    unbilled: new Map(),
    settlements: new Map(),
    closedHolds: new Map(),
    tombstones: new Map(),
    pending: new Map(),
  };
}

function hasLedgerEntries(entry: LocalLedgerEntry): boolean {
  return (
    entry.holds.size > 0 ||
    entry.unbilled.size > 0 ||
    entry.settlements.size > 0 ||
    entry.closedHolds.size > 0 ||
    entry.tombstones.size > 0 ||
    entry.pending.size > 0
  );
}

function sweepLocalLedgers(now: number): void {
  if (now - lastLocalLedgerSweepAt < LOCAL_LEDGER_SWEEP_INTERVAL_MS) return;
  lastLocalLedgerSweepAt = now;
  for (const [organizationId, entry] of [...localLedgers]) {
    const idle = now - entry.touchedAt;
    if (idle >= METADATA_TTL_MS) {
      pruneLocalLedger(entry, now, false);
      if (!hasLedgerEntries(entry)) localLedgers.delete(organizationId);
    } else {
      pruneLocalLedger(entry, now);
    }
  }
}

function ledgerEntry(organizationId: string, now = Date.now()): LocalLedgerEntry {
  sweepLocalLedgers(now);
  const existing = localLedgers.get(organizationId);
  if (existing) {
    pruneLocalLedger(existing, now);
    if (!hasLedgerEntries(existing) && now - existing.touchedAt >= METADATA_TTL_MS) {
      localLedgers.delete(organizationId);
    } else {
      existing.touchedAt = now;
      return existing;
    }
  }
  const entry = newLedgerEntry(now);
  localLedgers.set(organizationId, entry);
  return entry;
}

function liveMarker(map: Map<string, number>, id: string, now: number): boolean {
  const expiry = map.get(id);
  if (expiry === undefined) return false;
  if (expiry > now) return true;
  map.delete(id);
  return false;
}

function setMarker(
  entry: LocalLedgerEntry,
  prefix: 'c' | 'd',
  map: Map<string, number>,
  id: string,
  now: number
): void {
  const existing = map.get(id);
  if (existing !== undefined && existing > now) return;
  if (!map.has(id) && map.size >= MAX_LOCAL_MARKERS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      entry.pending.delete(`${prefix}:${oldest}`);
    }
  }
  const expiry = now + TOMBSTONE_TTL_MS;
  map.set(id, expiry);
  entry.pending.set(`${prefix}:${id}`, String(expiry));
}

function clearPendingReservation(entry: LocalLedgerEntry, id: string): void {
  for (const field of [`h:${id}`, `hx:${id}`, `u:${id}`, `ux:${id}`, `s:${id}`, `sx:${id}`]) {
    entry.pending.delete(field);
  }
}

function trimPending(entry: LocalLedgerEntry, now: number): void {
  const tombstoned = new Set<string>();
  const closed = new Set<string>();
  for (const [field, value] of [...entry.pending]) {
    if (field.startsWith('d:') || field.startsWith('c:')) {
      if (value === null) {
        entry.pending.delete(field);
        continue;
      }
      const expiry = Number(value);
      if (Number.isFinite(expiry) && expiry <= now) {
        entry.pending.delete(field);
        continue;
      }
      if (field.startsWith('d:')) tombstoned.add(field.slice(2));
      else closed.add(field.slice(2));
    }
  }
  for (const field of [...entry.pending.keys()]) {
    const separator = field.indexOf(':');
    const prefix = field.slice(0, separator);
    const id = field.slice(separator + 1);
    if (
      prefix !== 'h' &&
      prefix !== 'hx' &&
      prefix !== 'u' &&
      prefix !== 'ux' &&
      prefix !== 's' &&
      prefix !== 'sx'
    ) {
      continue;
    }
    if (tombstoned.has(id) || ((prefix === 'h' || prefix === 'hx') && closed.has(id))) {
      entry.pending.delete(field);
    }
  }
  while (entry.pending.size > MAX_PENDING_ENTRIES) {
    let candidate: string | undefined;
    for (const field of entry.pending.keys()) {
      if (field.startsWith('c:') || field.startsWith('d:')) {
        candidate = field;
        break;
      }
    }
    if (candidate === undefined) candidate = entry.pending.keys().next().value;
    if (candidate === undefined) break;
    entry.pending.delete(candidate);
  }
}

function retireReservation(entry: LocalLedgerEntry, id: string, now: number): void {
  entry.holds.delete(id);
  entry.unbilled.delete(id);
  entry.settlements.delete(id);
  clearPendingReservation(entry, id);
  setMarker(entry, 'd', entry.tombstones, id, now);
}

function pruneLocalLedger(entry: LocalLedgerEntry, now: number, tombstoneExpired = true): void {
  for (const [id, hold] of [...entry.holds]) {
    if (hold.expiresAt <= now) {
      entry.holds.delete(id);
      if (tombstoneExpired) {
        retireReservation(entry, id, now);
      } else {
        clearPendingReservation(entry, id);
      }
    }
  }
  for (const [id, unbilled] of [...entry.unbilled]) {
    if (unbilled.expiresAt <= now) {
      entry.unbilled.delete(id);
      if (tombstoneExpired) {
        retireReservation(entry, id, now);
      } else {
        clearPendingReservation(entry, id);
      }
    }
  }
  for (const [id, settlement] of [...entry.settlements]) {
    if (settlement.expiresAt <= now) {
      entry.settlements.delete(id);
      entry.pending.delete(`s:${id}`);
      entry.pending.delete(`sx:${id}`);
    }
  }
  for (const [prefix, map] of [
    ['c', entry.closedHolds],
    ['d', entry.tombstones],
  ] as const) {
    for (const [id, expiry] of [...map]) {
      if (expiry <= now) {
        map.delete(id);
        entry.pending.delete(`${prefix}:${id}`);
      }
    }
  }
  trimPending(entry, now);
}

function resolveLocalSettlements(entry: LocalLedgerEntry, now: number): void {
  if (!entry.observed) return;
  for (const [id, settlement] of [...entry.settlements]) {
    if (settlement.watermark <= 0 || entry.used >= settlement.watermark) {
      entry.settlements.delete(id);
      entry.unbilled.delete(id);
      clearPendingReservation(entry, id);
      setMarker(entry, 'd', entry.tombstones, id, now);
    }
  }
}

function observeLocalLedger(
  entry: LocalLedgerEntry,
  payer: EnkryptCreditPayer | null,
  now: number
): void {
  pruneLocalLedger(entry, now);
  if (payer) {
    if (!entry.observed) {
      entry.used = payer.microdollarsUsed;
      entry.total = payer.totalMicrodollarsAcquired;
      entry.observed = true;
    } else {
      if (payer.microdollarsUsed > entry.used) entry.used = payer.microdollarsUsed;
      if (payer.totalMicrodollarsAcquired > entry.total) {
        entry.total = payer.totalMicrodollarsAcquired;
      }
    }
  }
  resolveLocalSettlements(entry, now);
  trimPending(entry, now);
}

function projectedAvailability(entry: LocalLedgerEntry): number {
  let held = 0;
  for (const hold of entry.holds.values()) held += hold.amount;
  let unbilled = 0;
  for (const unbilledEntry of entry.unbilled.values()) unbilled += unbilledEntry.amount;
  return entry.total - (entry.used + held + unbilled);
}

function applyPendingField(entry: LocalLedgerEntry, field: string, value: PendingValue): void {
  if (field.startsWith('h:')) {
    const id = field.slice(2);
    if (value === null) entry.holds.delete(id);
    else {
      const existing = entry.holds.get(id);
      entry.holds.set(id, { amount: Number(value), expiresAt: existing?.expiresAt ?? 0 });
    }
  } else if (field.startsWith('hx:')) {
    const id = field.slice(3);
    const existing = entry.holds.get(id);
    if (existing && value !== null) existing.expiresAt = Number(value);
  } else if (field.startsWith('u:')) {
    const id = field.slice(2);
    if (value === null) entry.unbilled.delete(id);
    else {
      const existing = entry.unbilled.get(id);
      entry.unbilled.set(id, { amount: Number(value), expiresAt: existing?.expiresAt ?? 0 });
    }
  } else if (field.startsWith('ux:')) {
    const id = field.slice(3);
    const existing = entry.unbilled.get(id);
    if (existing && value !== null) existing.expiresAt = Number(value);
  } else if (field.startsWith('s:')) {
    const id = field.slice(2);
    if (value === null) entry.settlements.delete(id);
    else {
      const existing = entry.settlements.get(id);
      entry.settlements.set(id, {
        watermark: Number(value),
        expiresAt: existing?.expiresAt ?? 0,
      });
    }
  } else if (field.startsWith('sx:')) {
    const id = field.slice(3);
    const existing = entry.settlements.get(id);
    if (existing && value !== null) existing.expiresAt = Number(value);
  } else if (field.startsWith('c:')) {
    const id = field.slice(2);
    if (value === null) entry.closedHolds.delete(id);
    else entry.closedHolds.set(id, Number(value));
  } else if (field.startsWith('d:')) {
    const id = field.slice(2);
    if (value === null) entry.tombstones.delete(id);
    else entry.tombstones.set(id, Number(value));
  }
}

function snapshotPending(entry: LocalLedgerEntry): SendSnapshot {
  return new Map(entry.pending);
}

function clearFlushedPending(entry: LocalLedgerEntry, sent: SendSnapshot): void {
  for (const [field, value] of sent) {
    if (entry.pending.has(field) && entry.pending.get(field) === value) {
      entry.pending.delete(field);
    }
  }
}

function parseLedgerResult(reply: unknown): LedgerSnapshot | null {
  if (typeof reply !== 'string') return null;
  const parts = reply.split('|');
  if (parts.length < 6) return null;
  const [status, versionRaw, usedRaw, totalRaw, availableRaw, epoch, ...entries] = parts;
  if (status !== 'ok' && status !== 'refused') return null;
  if (typeof epoch !== 'string' || epoch.length === 0) return null;
  const version = Number(versionRaw);
  const used = Number(usedRaw);
  const total = Number(totalRaw);
  const available = Number(availableRaw);
  if (
    !Number.isFinite(version) ||
    !Number.isFinite(used) ||
    !Number.isFinite(total) ||
    !Number.isFinite(available)
  ) {
    return null;
  }
  const snapshot: LedgerSnapshot = {
    refused: status === 'refused',
    version,
    used,
    total,
    available,
    epoch,
    holds: new Map(),
    unbilled: new Map(),
    settlements: new Map(),
    closedHolds: new Map(),
    tombstones: new Map(),
  };
  const raw = new Map<string, number>();
  for (const entry of entries) {
    const separator = entry.indexOf('=');
    if (separator < 0) return null;
    const field = entry.slice(0, separator);
    const value = Number(entry.slice(separator + 1));
    if (!Number.isFinite(value)) return null;
    raw.set(field, value);
  }
  for (const [field, value] of raw) {
    if (field.startsWith('h:')) {
      const id = field.slice(2);
      snapshot.holds.set(id, {
        amount: value,
        expiresAt: raw.get(`hx:${id}`) ?? 0,
      });
    } else if (field.startsWith('u:')) {
      const id = field.slice(2);
      snapshot.unbilled.set(id, {
        amount: value,
        expiresAt: raw.get(`ux:${id}`) ?? 0,
      });
    } else if (field.startsWith('s:')) {
      const id = field.slice(2);
      snapshot.settlements.set(id, {
        watermark: value,
        expiresAt: raw.get(`sx:${id}`) ?? 0,
      });
    } else if (field.startsWith('c:')) {
      snapshot.closedHolds.set(field.slice(2), value);
    } else if (field.startsWith('d:')) {
      snapshot.tombstones.set(field.slice(2), value);
    }
  }
  return snapshot;
}

function applySnapshot(entry: LocalLedgerEntry, snapshot: LedgerSnapshot, now: number): boolean {
  if (entry.retiredEpochs.has(snapshot.epoch)) return false;
  const previousEpoch = entry.epoch;
  const reset = previousEpoch !== null && snapshot.epoch !== previousEpoch;
  if (reset && previousEpoch !== null) {
    entry.retiredEpochs.add(previousEpoch);
    if (entry.retiredEpochs.size > MAX_RETIRED_EPOCHS) {
      const oldest = entry.retiredEpochs.values().next().value;
      if (oldest !== undefined) entry.retiredEpochs.delete(oldest);
    }
  }
  if (!reset && snapshot.version < entry.version) return false;
  entry.version = snapshot.version;
  entry.epoch = snapshot.epoch;
  entry.used = Math.max(entry.used, snapshot.used);
  entry.total = Math.max(entry.total, snapshot.total);
  entry.observed = true;
  entry.holds = new Map([...snapshot.holds].map(([id, value]) => [id, { ...value }] as const));
  entry.unbilled = new Map(
    [...snapshot.unbilled].map(([id, value]) => [id, { ...value }] as const)
  );
  entry.settlements = new Map(
    [...snapshot.settlements].map(([id, value]) => [id, { ...value }] as const)
  );
  entry.closedHolds = new Map(snapshot.closedHolds);
  entry.tombstones = new Map(snapshot.tombstones);
  // Preserve local changes made while this Redis operation was in flight.
  for (const [field, value] of entry.pending) {
    applyPendingField(entry, field, value);
  }
  pruneLocalLedger(entry, now);
  resolveLocalSettlements(entry, now);
  if (projectedAvailability(entry) < ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS) {
    entry.atomic = true;
  }
  trimPending(entry, now);
  return true;
}

function applyLedgerResult(
  entry: LocalLedgerEntry,
  snapshot: LedgerSnapshot,
  sent: SendSnapshot
): boolean {
  const applied = applySnapshot(entry, snapshot, Date.now());
  if (applied || (entry.epoch !== null && snapshot.epoch === entry.epoch)) {
    clearFlushedPending(entry, sent);
  }
  return applied;
}

type LedgerOperation = 'reserve' | 'release' | 'reconcile' | 'settle' | 'sync';

type LedgerRequest = {
  client: () => Promise<RedisClient>;
  organizationId: string;
  entry: LocalLedgerEntry;
  payer: EnkryptCreditPayer | null;
  op: LedgerOperation;
  id: string;
  amount: number;
  requiredAvailable: number;
  settleCharged: number;
  pending: SendSnapshot;
};

async function redisLedger(request: LedgerRequest): Promise<LedgerSnapshot | null> {
  try {
    const redis = await request.client();
    const now = Date.now();
    const entry = request.entry;
    const args: Array<string | number> = [
      request.payer?.microdollarsUsed ?? 0,
      request.payer?.totalMicrodollarsAcquired ?? 0,
      now,
      HOLD_TTL_MS,
      RISK_WINDOW_MS,
      entry.observed ? entry.used : 0,
      entry.observed ? entry.total : 0,
      request.op,
      request.id,
      request.amount,
      request.requiredAvailable,
      request.settleCharged,
      request.pending.size,
    ];
    for (const [field, value] of request.pending) {
      args.push(field);
      args.push(value === null ? '' : value);
    }
    args.push(createUsageId());
    const reply = await redis.eval(
      LEDGER_SCRIPT,
      [enkryptCreditReservationRedisKey(request.organizationId)],
      args
    );
    return parseLedgerResult(reply);
  } catch {
    return null;
  }
}

function localReserve(
  entry: LocalLedgerEntry,
  payer: EnkryptCreditPayer,
  id: string,
  delta: number,
  requiredAvailable: number,
  now: number
): { ok: true } | { ok: false; availableMicrodollars: number } {
  observeLocalLedger(entry, payer, now);
  if (entry.holds.has(id)) return { ok: true };
  if (
    liveMarker(entry.tombstones, id, now) ||
    liveMarker(entry.closedHolds, id, now) ||
    entry.settlements.has(id)
  ) {
    return { ok: false, availableMicrodollars: Math.max(0, projectedAvailability(entry)) };
  }
  const available = projectedAvailability(entry);
  if (available < requiredAvailable || available < delta) {
    return { ok: false, availableMicrodollars: Math.max(0, available) };
  }
  const expiresAt = now + HOLD_TTL_MS;
  entry.holds.set(id, { amount: delta, expiresAt });
  entry.pending.set(`h:${id}`, String(delta));
  entry.pending.set(`hx:${id}`, String(expiresAt));
  if (projectedAvailability(entry) < ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS) {
    entry.atomic = true;
  }
  trimPending(entry, now);
  return { ok: true };
}

function localRelease(entry: LocalLedgerEntry, payer: EnkryptCreditPayer, id: string, now: number) {
  observeLocalLedger(entry, payer, now);
  retireReservation(entry, id, now);
  trimPending(entry, now);
}

function localReconcile(
  entry: LocalLedgerEntry,
  payer: EnkryptCreditPayer,
  id: string,
  actualMicrodollars: number,
  now: number
): void {
  observeLocalLedger(entry, payer, now);
  entry.holds.delete(id);
  if (actualMicrodollars <= 0) {
    retireReservation(entry, id, now);
    trimPending(entry, now);
    return;
  }
  if (liveMarker(entry.tombstones, id, now)) {
    trimPending(entry, now);
    return;
  }
  if (!liveMarker(entry.closedHolds, id, now)) {
    setMarker(entry, 'c', entry.closedHolds, id, now);
  }
  const existing = entry.unbilled.get(id);
  if (existing) {
    if (actualMicrodollars > existing.amount) {
      existing.amount = actualMicrodollars;
      entry.pending.set(`u:${id}`, String(actualMicrodollars));
    }
    if (existing.expiresAt <= now) {
      existing.expiresAt = now + RISK_WINDOW_MS;
      entry.pending.set(`ux:${id}`, String(existing.expiresAt));
    }
  } else {
    const expiresAt = now + RISK_WINDOW_MS;
    entry.unbilled.set(id, { amount: actualMicrodollars, expiresAt });
    entry.pending.set(`u:${id}`, String(actualMicrodollars));
    entry.pending.set(`ux:${id}`, String(expiresAt));
  }
  resolveLocalSettlements(entry, now);
  trimPending(entry, now);
}

function localSettle(
  entry: LocalLedgerEntry,
  id: string,
  chargedMicrodollars: number,
  watermarkMicrodollars: number,
  now: number
): void {
  pruneLocalLedger(entry, now);
  if (chargedMicrodollars <= 0) {
    retireReservation(entry, id, now);
    trimPending(entry, now);
    return;
  }
  if (liveMarker(entry.tombstones, id, now)) return;
  entry.holds.delete(id);
  if (!liveMarker(entry.closedHolds, id, now)) {
    entry.pending.set(`h:${id}`, null);
    entry.pending.set(`hx:${id}`, null);
  }
  const existing = entry.settlements.get(id);
  if (!existing || existing.expiresAt <= now) {
    const expiresAt = now + RISK_WINDOW_MS;
    entry.settlements.set(id, { watermark: watermarkMicrodollars, expiresAt });
    entry.pending.set(`s:${id}`, String(watermarkMicrodollars));
    entry.pending.set(`sx:${id}`, String(expiresAt));
  }
  const unbilled = entry.unbilled.get(id);
  if (!unbilled) {
    const expiresAt = now + RISK_WINDOW_MS;
    entry.unbilled.set(id, { amount: chargedMicrodollars, expiresAt });
    entry.pending.set(`u:${id}`, String(chargedMicrodollars));
    entry.pending.set(`ux:${id}`, String(expiresAt));
  } else {
    if (chargedMicrodollars > unbilled.amount) {
      unbilled.amount = chargedMicrodollars;
      entry.pending.set(`u:${id}`, String(chargedMicrodollars));
    }
    if (unbilled.expiresAt <= now) {
      unbilled.expiresAt = now + RISK_WINDOW_MS;
      entry.pending.set(`ux:${id}`, String(unbilled.expiresAt));
    }
  }
  resolveLocalSettlements(entry, now);
  trimPending(entry, now);
}

export type EnkryptCreditBudget = {
  organizationId: string;
  /** Holds one call's credit before scanning starts. */
  reserveInitial(): Promise<{ ok: true } | { ok: false; availableMicrodollars: number }>;
  /** Refunds the initial hold if no call consumed it. */
  releaseInitial(): Promise<void>;
  /** Reserves credit for one outbound call. The first call consumes the initial hold. */
  reserveCall(): Promise<
    { ok: true; reservationId: string; reservedMicrodollars: number } | { ok: false }
  >;
  /** Reconciles a completed call; a null actual cost keeps the conservative reservation. */
  reconcileCall(
    reservationId: string,
    reservedMicrodollars: number,
    actualMicrodollars: number | null
  ): Promise<void>;
  /** Refunds a call reservation that was never sent. */
  releaseCall(reservationId: string, reservedMicrodollars: number): Promise<void>;
  /** Resolves once every deferred Redis synchronization has settled. */
  settled(): Promise<void>;
};

export function createEnkryptCreditBudget(
  organizationId: string,
  payer: EnkryptCreditPayer
): EnkryptCreditBudget {
  const canonical = organizationId.toLowerCase();
  const initialBalance = payer.totalMicrodollarsAcquired - payer.microdollarsUsed;
  const pending = new Set<Promise<void>>();
  let initialId: string | null = null;
  let initialState: 'none' | 'held' | 'consumed' | 'released' = 'none';

  const entry = ledgerEntry(canonical);
  if (initialBalance < ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS) {
    entry.atomic = true;
  }

  const track = (promise: Promise<void>): Promise<void> => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
    return promise;
  };

  const deferredSync = (): void => {
    const sent = snapshotPending(entry);
    if (sent.size === 0) return;
    void track(
      redisLedger({
        client: getDeferredRedisClient,
        organizationId: canonical,
        entry,
        payer,
        op: 'sync',
        id: '',
        amount: 0,
        requiredAvailable: 0,
        settleCharged: 0,
        pending: sent,
      }).then(result => {
        if (result === null) return;
        applyLedgerResult(entry, result, sent);
      })
    );
  };

  const runAtomic = async (
    op: Exclude<LedgerOperation, 'sync'>,
    id: string,
    amount: number,
    requiredAvailable: number,
    settleCharged = 0
  ): Promise<LedgerSnapshot | null> => {
    const sent = snapshotPending(entry);
    const result = await redisLedger({
      client: getRedisClient,
      organizationId: canonical,
      entry,
      payer,
      op,
      id,
      amount,
      requiredAvailable,
      settleCharged,
      pending: sent,
    });
    if (result !== null) {
      applyLedgerResult(entry, result, sent);
    }
    return result;
  };

  const reserve = async (
    id: string,
    delta: number,
    requiredAvailable: number
  ): Promise<{ ok: true } | { ok: false; availableMicrodollars: number }> => {
    const now = Date.now();
    observeLocalLedger(entry, payer, now);
    const useAtomic =
      entry.atomic ||
      projectedAvailability(entry) < ENKRYPT_SYNC_RESERVATION_THRESHOLD_MICRODOLLARS;
    if (useAtomic) {
      entry.atomic = true;
      const snapshot = await runAtomic('reserve', id, delta, requiredAvailable);
      if (snapshot !== null) {
        if (snapshot.refused) {
          return { ok: false, availableMicrodollars: snapshot.available };
        }
        return { ok: true };
      }
    }
    const result = localReserve(entry, payer, id, delta, requiredAvailable, now);
    deferredSync();
    return result;
  };

  const release = async (id: string): Promise<void> => {
    const now = Date.now();
    observeLocalLedger(entry, payer, now);
    if (entry.atomic) {
      const snapshot = await runAtomic('release', id, 0, 0);
      if (snapshot !== null) return;
    }
    localRelease(entry, payer, id, now);
    deferredSync();
  };

  const reconcile = async (id: string, actualMicrodollars: number): Promise<void> => {
    const now = Date.now();
    observeLocalLedger(entry, payer, now);
    if (entry.atomic) {
      const snapshot = await runAtomic('reconcile', id, actualMicrodollars, 0);
      if (snapshot !== null) return;
    }
    localReconcile(entry, payer, id, actualMicrodollars, now);
    deferredSync();
  };

  return {
    organizationId,
    async reserveInitial() {
      const id = createUsageId();
      const result = await reserve(
        id,
        ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
        Math.max(ENKRYPT_CALL_RESERVATION_MICRODOLLARS, ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS)
      );
      if (!result.ok) return result;
      initialId = id;
      initialState = 'held';
      return { ok: true };
    },
    async releaseInitial() {
      if (initialState !== 'held' || initialId === null) return;
      const id = initialId;
      initialState = 'released';
      await release(id);
    },
    async reserveCall() {
      if (initialState === 'held' && initialId !== null) {
        initialState = 'consumed';
        return {
          ok: true,
          reservationId: initialId,
          reservedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
        };
      }
      const id = createUsageId();
      const result = await reserve(
        id,
        ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
        ENKRYPT_CALL_RESERVATION_MICRODOLLARS
      );
      return result.ok
        ? {
            ok: true,
            reservationId: id,
            reservedMicrodollars: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
          }
        : { ok: false };
    },
    async reconcileCall(reservationId, reservedMicrodollars, actualMicrodollars) {
      // A call that reported no cost still consumes Enkrypt's side effects; keep the conservative
      // hold as unbilled spend through the risk window until the billing writer settles it.
      await reconcile(
        reservationId,
        actualMicrodollars === null ? reservedMicrodollars : actualMicrodollars
      );
    },
    async releaseCall(reservationId) {
      await release(reservationId);
    },
    async settled() {
      await Promise.all([...pending]);
    },
  };
}

function waitForSyncRetry(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function flushDeferredSettlement(organizationId: string, entry: LocalLedgerEntry): Promise<void> {
  const existing = deferredSettlementSyncs.get(organizationId);
  if (existing) return existing;
  const run = (async () => {
    for (let attempt = 0; attempt < SETTLEMENT_SYNC_ATTEMPTS; attempt += 1) {
      const sent = snapshotPending(entry);
      if (sent.size === 0) return;
      const result = await redisLedger({
        client: getDeferredRedisClient,
        organizationId,
        entry,
        payer: null,
        op: 'sync',
        id: '',
        amount: 0,
        requiredAvailable: 0,
        settleCharged: 0,
        pending: sent,
      });
      if (result !== null) {
        applyLedgerResult(entry, result, sent);
        if (snapshotPending(entry).size === 0) return;
        continue;
      }
      if (attempt + 1 < SETTLEMENT_SYNC_ATTEMPTS) {
        await waitForSyncRetry(SETTLEMENT_SYNC_RETRY_MS * 2 ** attempt);
      }
    }
  })().finally(() => {
    deferredSettlementSyncs.delete(organizationId);
  });
  deferredSettlementSyncs.set(organizationId, run);
  return run;
}

export type EnkryptBillingSettlement = {
  organizationId: string;
  usageId: string;
  chargedMicrodollars: number;
  /**
   * The organization's `microdollars_used` after this Enkrypt debit committed. An observed payer
   * snapshot at or above this watermark proves this charge is included in that snapshot.
   */
  watermarkMicrodollars: number;
};

/**
 * Records that a completed Enkrypt call's billing write committed. Zero-cost writes release the
 * conservative hold immediately; charged writes carry a watermark so the unbilled reservation
 * retires only once the gateway's payer snapshot has reached it. Unrelated charges in the payer's
 * total never retire Enkrypt spend because they do not match this identifiable marker.
 */
export async function settleEnkryptCreditUsage(
  settlement: EnkryptBillingSettlement
): Promise<void> {
  const canonical = settlement.organizationId.toLowerCase();
  const now = Date.now();
  const entry = ledgerEntry(canonical, now);
  const sent = snapshotPending(entry);
  const result = await redisLedger({
    client: getDeferredRedisClient,
    organizationId: canonical,
    entry,
    payer: null,
    op: 'settle',
    id: settlement.usageId,
    amount: settlement.watermarkMicrodollars,
    requiredAvailable: 0,
    settleCharged: settlement.chargedMicrodollars,
    pending: sent,
  });
  if (result !== null) {
    applyLedgerResult(entry, result, sent);
    return;
  }
  localSettle(
    entry,
    settlement.usageId,
    settlement.chargedMicrodollars,
    settlement.watermarkMicrodollars,
    now
  );
  await flushDeferredSettlement(canonical, entry);
}

export type EnkryptCallReservation =
  | {
      kind: 'reserved';
      reservationId: string;
      reconcile(actualMicrodollars: number | null): Promise<void>;
      release(): Promise<void>;
    }
  | { kind: 'refused'; reason: 'budget_exceeded' | 'scan_limit_exceeded' };

export type EnkryptCallGate = {
  reserve(): Promise<EnkryptCallReservation>;
  settled(): Promise<void>;
};

/**
 * Enforces a request-wide call cap and credit reservation across both its blocking and log-only
 * scans. Exhaustion of either limit latches for the rest of the request.
 */
export function createEnkryptCallGate(
  budget?: EnkryptCreditBudget,
  maxCalls = ENKRYPT_MAX_CALLS_PER_REQUEST
): EnkryptCallGate {
  let reservedCalls = 0;
  let refused: 'budget_exceeded' | 'scan_limit_exceeded' | null = null;
  const pending = new Set<Promise<void>>();

  const track = (promise: Promise<void>): Promise<void> => {
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
    return promise;
  };

  return {
    async reserve() {
      if (refused) return { kind: 'refused', reason: refused };
      if (reservedCalls >= maxCalls) {
        refused = 'scan_limit_exceeded';
        return { kind: 'refused', reason: refused };
      }
      reservedCalls += 1;
      if (!budget) {
        return {
          kind: 'reserved',
          reservationId: createUsageId(),
          reconcile: async () => {},
          release: async () => {},
        };
      }
      const reservation = await budget.reserveCall();
      if (!reservation.ok) {
        refused = 'budget_exceeded';
        return { kind: 'refused', reason: refused };
      }
      let settled = false;
      return {
        kind: 'reserved',
        reservationId: reservation.reservationId,
        reconcile: actualMicrodollars => {
          if (settled) return Promise.resolve();
          settled = true;
          return track(
            budget.reconcileCall(
              reservation.reservationId,
              reservation.reservedMicrodollars,
              actualMicrodollars
            )
          );
        },
        release: () => {
          if (settled) return Promise.resolve();
          settled = true;
          return track(
            budget.releaseCall(reservation.reservationId, reservation.reservedMicrodollars)
          );
        },
      };
    },
    async settled() {
      await Promise.all([...pending]);
      await budget?.settled();
    },
  };
}

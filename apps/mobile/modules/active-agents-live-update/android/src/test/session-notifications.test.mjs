/* eslint-disable import/no-nodejs-modules, unicorn/prefer-module, max-lines, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-argument -- node types are unavailable to type-aware lint for this standalone .mjs harness */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOTIFICATIONS = readFileSync(
  join(HERE, '../main/java/com/kilocode/activeagentsliveupdate/SessionNotifications.kt'),
  'utf8'
);

/** The text of one Kotlin function body, from its signature to its closing brace. */
function body(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start !== -1, `${signature} is missing`);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  return source.slice(start);
}

const POST_BODY = body(NOTIFICATIONS, 'fun post(');
const SKIP_HELPER = body(NOTIFICATIONS, 'private fun canSkipUnchangedPost(');

/**
 * The behavioural harness below mirrors the native posting pipeline with an
 * explicit clock and work counters. It is wired to the real guard in the Kotlin
 * source: if the early return or any of its decisions is removed, repeated
 * identical posts stop skipping and the work-count test fails.
 */
const DEDUPE_GUARD =
  /if \(allowDedupe &&\s+canSkipUnchangedPost\(context, card, storedJson, previousJson, timeoutMs, nowMs\)\s*\) \{\s*return\s*\}/.test(
    POST_BODY
  );
const DEDUPE_DECISIONS = [
  'timeoutMs > 0',
  'previousJson != storedJson',
  'canShow(context, CHANNEL_ID)',
  'LEGACY_RETIRED_PREFIX + card.sessionId',
  'postSuccesses[card.sessionId]',
  'record.cardJson != storedJson',
  'record.quietPhase != quietPhaseOf(card, nowMs)',
  'record.promotionCapable != PromotionGate.capable(context)',
  'activePostNonce(context, card.sessionId) == record.nonce',
].every(fragment => SKIP_HELPER.includes(fragment));
const DEDUPE_ENABLED = DEDUPE_GUARD && DEDUPE_DECISIONS;

const MAX_RECORDS = 32;
const TTL_MS = 5 * 60 * 1000;
const NOTIFICATION_ID = 20_001;

const CARD_FIELDS = [
  'sessionId',
  'userId',
  'organizationId',
  'title',
  'text',
  'subText',
  'expandedText',
  'compactText',
  'openLabel',
  'openUrl',
  'approveLabel',
  'approvalKey',
  'whenMs',
  'chronometer',
  'quietAtMs',
  'quietWhenMs',
  'quietText',
  'promotion',
  'color',
];

const NULLABLE_FIELDS = [
  'userId',
  'organizationId',
  'subText',
  'expandedText',
  'compactText',
  'approveLabel',
  'approvalKey',
  'quietText',
];

function normalizeCard(card) {
  const normalized = {
    sessionId: '',
    userId: null,
    organizationId: null,
    title: '',
    text: '',
    subText: null,
    expandedText: null,
    compactText: null,
    openLabel: 'Open',
    openUrl: 'kiloapp://session',
    approveLabel: null,
    approvalKey: null,
    whenMs: 1_700_000_000_000,
    chronometer: false,
    quietAtMs: 0,
    quietWhenMs: 0,
    quietText: null,
    promotion: false,
    color: '#4F5A10',
    ...card,
  };
  for (const field of NULLABLE_FIELDS) {
    normalized[field] = normalized[field] ?? null;
  }
  return normalized;
}

function serializeCard(card) {
  const written = {};
  for (const field of CARD_FIELDS) {
    const value = card[field];
    written[field] = NULLABLE_FIELDS.includes(field) ? (value ?? '') : value;
  }
  if (card.finishedUntil !== undefined && card.finishedUntil !== null) {
    written.finishedUntil = card.finishedUntil;
  }
  return JSON.stringify(written);
}

function cardFromJson(json) {
  const card = normalizeCard({});
  for (const field of CARD_FIELDS) {
    if (NULLABLE_FIELDS.includes(field)) {
      const raw = json[field];
      const value = raw !== null && raw !== undefined && raw !== '' ? raw : null;
      card[field] = value;
    } else {
      card[field] = json[field];
    }
  }
  if (json.finishedUntil !== undefined) {
    card.finishedUntil = json.finishedUntil;
  }
  return card;
}

function shownCard(card, nowMs) {
  const quiet = card.quietText;
  if (card.quietAtMs <= 0 || quiet === null || nowMs < Math.floor(card.quietAtMs)) {
    return { ...card };
  }
  return {
    ...card,
    text: quiet,
    whenMs: card.quietWhenMs,
    quietAtMs: 0,
    quietText: null,
  };
}

function quietPhaseOf(card, nowMs) {
  return card.quietAtMs > 0 && card.quietText !== null && nowMs >= Math.floor(card.quietAtMs);
}

function tagOf(sessionId) {
  return `followed-session:${sessionId}`;
}

function sessionKey(sessionId) {
  return `session:${sessionId}`;
}

function legacyKey(sessionId) {
  return `legacy-retired:${sessionId}`;
}

function retiringKey(sessionId) {
  return `retiring:${sessionId}`;
}

function createWorld() {
  const prefs = new Map();
  const notifications = new Map();
  const alarms = new Map();
  const actions = new Map();
  const records = new Map();
  const work = {
    persist: 0,
    notify: 0,
    alarm: 0,
    builder: 0,
    legacyCleanup: 0,
    abandon: 0,
    skipped: 0,
  };
  let wallMs = 1_700_000_000_000;
  let elapsedMs = 1_000;
  let notificationAvailable = true;
  let promotionCapable = false;
  let commitResult = true;
  let notifyThrows = false;
  let nonceCounter = 0;

  function invalidate(sessionId) {
    records.delete(sessionId);
  }

  function expire(elapsed) {
    for (const [sessionId, record] of records) {
      const expired =
        elapsed < record.postedAtElapsedMs || elapsed - record.postedAtElapsedMs >= TTL_MS;
      if (expired) {
        records.delete(sessionId);
      }
    }
  }

  function recordSuccess(record) {
    expire(elapsedMs);
    records.delete(record.sessionId);
    records.set(record.sessionId, {
      cardJson: record.cardJson,
      nonce: record.nonce,
      postedAtElapsedMs: elapsedMs,
      quietPhase: record.quietPhase,
      promotionCapable: record.capable,
    });
    while (records.size > MAX_RECORDS) {
      const eldest = records.keys().next().value;
      records.delete(eldest);
    }
  }

  function activeNonce(sessionId) {
    const active = notifications.get(tagOf(sessionId));
    return active ? active.nonce : null;
  }

  function canSkip(input) {
    const { card, storedJson, previousJson, timeoutMs, nowMs } = input;
    if (!DEDUPE_ENABLED) {
      return false;
    }
    if (timeoutMs > 0) {
      return false;
    }
    if (previousJson !== storedJson) {
      return false;
    }
    if (!notificationAvailable) {
      return false;
    }
    if (!prefs.get(legacyKey(card.sessionId))) {
      return false;
    }
    expire(elapsedMs);
    const record = records.get(card.sessionId);
    if (!record) {
      return false;
    }
    if (record.cardJson !== storedJson) {
      return false;
    }
    if (record.quietPhase !== quietPhaseOf(card, nowMs)) {
      return false;
    }
    if (record.promotionCapable !== promotionCapable) {
      return false;
    }
    return activeNonce(card.sessionId) === record.nonce;
  }

  function restoreStored(sessionId, previousJson) {
    work.persist += 1;
    if (!commitResult) {
      return;
    }
    if (previousJson === null) {
      prefs.delete(sessionKey(sessionId));
      prefs.delete(legacyKey(sessionId));
    } else {
      prefs.set(sessionKey(sessionId), previousJson);
    }
  }

  function abandonPost(card, previousJson, previousApprovalKey) {
    invalidate(card.sessionId);
    restoreStored(card.sessionId, previousJson);
    if (card.approvalKey !== null && card.approvalKey !== previousApprovalKey) {
      actions.delete(`approve:${card.sessionId}:${card.approvalKey}`);
    }
    work.abandon += 1;
  }

  function updateRetiring(sessionId, change) {
    work.persist += 1;
    if (!commitResult) {
      return false;
    }
    const current = new Set(JSON.parse(prefs.get(retiringKey(sessionId)) ?? '[]'));
    const next = change(current);
    if (next.size === 0) {
      prefs.delete(retiringKey(sessionId));
    } else {
      prefs.set(retiringKey(sessionId), JSON.stringify([...next]));
    }
    return true;
  }

  function sweepRetiring(sessionId, keep = new Set()) {
    const stored = new Set(JSON.parse(prefs.get(retiringKey(sessionId)) ?? '[]'));
    const cancelled = [...stored].filter(key => !keep.has(key));
    if (cancelled.length === 0) {
      return true;
    }
    for (const key of cancelled) {
      actions.delete(`approve:${sessionId}:${key}`);
    }
    const cancelledSet = new Set(cancelled);
    return updateRetiring(
      sessionId,
      keys => new Set([...keys].filter(key => !cancelledSet.has(key)))
    );
  }

  function retire(sessionId, approvalKey) {
    const recorded = updateRetiring(sessionId, keys => new Set([...keys, approvalKey]));
    actions.delete(`approve:${sessionId}:${approvalKey}`);
    const cleared = updateRetiring(sessionId, keys => {
      const next = new Set(keys);
      next.delete(approvalKey);
      return next;
    });
    return recorded && cleared;
  }

  function scheduleQuiet(card, nowMs) {
    work.alarm += 1;
    const quietAt = Math.floor(card.quietAtMs);
    if (quietAt <= nowMs || card.quietText === null) {
      alarms.delete(card.sessionId);
      return;
    }
    work.alarm += 1;
    alarms.set(card.sessionId, quietAt);
  }

  function post(input, dismissAfterMs = 0, options = {}) {
    const card = normalizeCard(input);
    const nowMs = wallMs;
    const timeoutMs = Math.max(0, Math.floor(dismissAfterMs));
    const previousJson = prefs.get(sessionKey(card.sessionId)) ?? null;
    const previousApprovalKey = previousJson
      ? cardFromJson(JSON.parse(previousJson)).approvalKey
      : null;
    const storedCard = {
      ...card,
      ...(timeoutMs > 0 ? { finishedUntil: nowMs + timeoutMs } : {}),
    };
    const storedJson = serializeCard(storedCard);
    if (
      options.allowDedupe !== false &&
      canSkip({ card, storedJson, previousJson, timeoutMs, nowMs })
    ) {
      work.skipped += 1;
      return { skipped: true, landed: true };
    }
    invalidate(card.sessionId);
    work.persist += 1;
    const persisted = commitResult;
    if (persisted) {
      prefs.set(sessionKey(card.sessionId), storedJson);
    }
    let legacyRetired = true;
    if (!prefs.get(legacyKey(card.sessionId))) {
      work.legacyCleanup += 1;
      work.persist += 1;
      const markerPersisted = commitResult;
      if (markerPersisted) {
        prefs.set(legacyKey(card.sessionId), true);
      }
      legacyRetired = markerPersisted;
    }
    const nonce = `nonce-${(nonceCounter += 1)}`;
    const shown = shownCard(card, nowMs);
    work.builder += 1;
    if (!notificationAvailable) {
      abandonPost(card, previousJson, previousApprovalKey);
      return { skipped: false, landed: false };
    }
    if (notifyThrows) {
      abandonPost(card, previousJson, previousApprovalKey);
      throw new Error('notify failed');
    }
    work.notify += 1;
    notifications.set(tagOf(card.sessionId), {
      id: NOTIFICATION_ID,
      nonce,
      shown,
      approvalKey: card.approvalKey,
      approveLabel: card.approveLabel,
      timeoutMs,
    });
    if (shown.approveLabel !== null && card.approvalKey !== null) {
      actions.set(`approve:${card.sessionId}:${card.approvalKey}`, true);
    }
    const swept = sweepRetiring(
      card.sessionId,
      new Set([card.approvalKey, previousApprovalKey].filter(key => key !== null))
    );
    let retired = true;
    if (previousApprovalKey !== null && previousApprovalKey !== card.approvalKey) {
      retired = retire(card.sessionId, previousApprovalKey);
    }
    scheduleQuiet(card, nowMs);
    if (timeoutMs === 0 && persisted && legacyRetired && swept && retired) {
      recordSuccess({
        sessionId: card.sessionId,
        cardJson: storedJson,
        nonce,
        quietPhase: quietPhaseOf(card, nowMs),
        capable: promotionCapable,
      });
    }
    return { skipped: false, landed: true };
  }

  function cancel(sessionId) {
    invalidate(sessionId);
    const stored = prefs.get(sessionKey(sessionId));
    const card = stored ? cardFromJson(JSON.parse(stored)) : null;
    notifications.delete(tagOf(sessionId));
    work.persist += 1;
    if (commitResult) {
      prefs.delete(sessionKey(sessionId));
      prefs.delete(legacyKey(sessionId));
    }
    alarms.delete(sessionId);
    if (card?.openUrl) {
      actions.delete(`open:${sessionId}`);
    }
    if (card?.approvalKey) {
      actions.delete(`approve:${sessionId}:${card.approvalKey}`);
    }
    actions.delete(`approve:${sessionId}:null`);
    actions.delete(`dismiss:${sessionId}`);
    sweepRetiring(sessionId);
    work.legacyCleanup += 1;
  }

  function postQuiet(sessionId, quietAtMs) {
    const stored = prefs.get(sessionKey(sessionId));
    if (!stored) {
      return;
    }
    const json = JSON.parse(stored);
    if (json.finishedUntil !== undefined) {
      return;
    }
    const card = cardFromJson(json);
    if (quietAtMs <= 0 || Math.floor(card.quietAtMs) !== quietAtMs) {
      return;
    }
    post(card, 0, { allowDedupe: false });
  }

  function restore(sessionId) {
    const stored = prefs.get(sessionKey(sessionId));
    if (!stored) {
      return;
    }
    const json = JSON.parse(stored);
    if (json.finishedUntil !== undefined) {
      return;
    }
    post(cardFromJson(json), 0, { allowDedupe: false });
  }

  return {
    prefs,
    notifications,
    alarms,
    actions,
    records,
    work,
    post,
    cancel,
    postQuiet,
    restore,
    setNow(ms) {
      wallMs = ms;
    },
    advanceWall(ms) {
      wallMs += ms;
    },
    setElapsed(ms) {
      elapsedMs = ms;
    },
    advanceElapsed(ms) {
      elapsedMs += ms;
    },
    setNotificationAvailable(value) {
      notificationAvailable = value;
    },
    setPromotionCapable(value) {
      promotionCapable = value;
    },
    setCommitResult(value) {
      commitResult = value;
    },
    setNotifyThrows(value) {
      notifyThrows = value;
    },
    deleteNotification(sessionId) {
      notifications.delete(tagOf(sessionId));
    },
    replaceNotification(sessionId, nonce) {
      const existing = notifications.get(tagOf(sessionId));
      notifications.set(tagOf(sessionId), { ...existing, nonce });
    },
  };
}

const CARD = {
  sessionId: 'session-1',
  userId: 'user-1',
  organizationId: 'org-1',
  title: 'Session 1',
  text: 'Working on it',
  subText: 'Agent',
  expandedText: 'Cost so far: $0.10',
  compactText: 'Working',
  openLabel: 'Open',
  openUrl: 'kiloapp://session/1',
  approveLabel: 'Approve',
  approvalKey: 'ask-1',
  whenMs: 1_700_000_000_000,
  chronometer: true,
  quietAtMs: 0,
  quietWhenMs: 0,
  quietText: null,
  promotion: false,
  color: '#4F5A10',
};

test('repeated identical live posts reuse the installed card without rebuild work', () => {
  const world = createWorld();
  world.post(CARD, 0);
  const afterFirst = { ...world.work };
  assert.equal(afterFirst.notify, 1);
  assert.ok(afterFirst.persist >= 1);
  assert.ok(afterFirst.alarm >= 1);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).shown.text, CARD.text);
  assert.equal(world.actions.has(`approve:${CARD.sessionId}:${CARD.approvalKey}`), true);

  for (let index = 0; index < 5; index += 1) {
    const result = world.post(CARD, 0);
    assert.equal(result.skipped, true);
  }
  assert.equal(world.work.persist, afterFirst.persist);
  assert.equal(world.work.notify, afterFirst.notify);
  assert.equal(world.work.alarm, afterFirst.alarm);
  assert.equal(world.work.builder, afterFirst.builder);
  assert.equal(world.work.skipped, 5);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).nonce, 'nonce-1');
  assert.equal(world.actions.has(`approve:${CARD.sessionId}:${CARD.approvalKey}`), true);
});

test('changed card fields and approval identities take the full posting path', () => {
  const world = createWorld();
  world.post(CARD, 0);
  const before = world.work.notify;
  assert.equal(world.post({ ...CARD, text: 'Still working' }, 0).skipped, false);
  assert.equal(world.work.notify, before + 1);
  assert.equal(
    world.post({ ...CARD, text: 'Still working', approvalKey: 'ask-2' }, 0).skipped,
    false
  );
  assert.equal(world.work.notify, before + 2);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).approvalKey, 'ask-2');
  assert.equal(world.actions.has(`approve:${CARD.sessionId}:ask-1`), false);
});

test('different sessions keep separate records and cards', () => {
  const world = createWorld();
  world.post(CARD, 0);
  assert.equal(world.post({ ...CARD, sessionId: 'session-2' }, 0).skipped, false);
  assert.equal(world.work.notify, 2);
  assert.equal(world.post(CARD, 0).skipped, true);
  assert.equal(world.post({ ...CARD, sessionId: 'session-2' }, 0).skipped, true);
  assert.equal(world.work.notify, 2);
});

test('a quiet-phase boundary redraws the card and arms the quiet alarm', () => {
  const world = createWorld();
  const working = {
    ...CARD,
    quietAtMs: 1_700_000_100_000,
    quietWhenMs: 1_700_000_000_000,
    quietText: 'Quiet for a while',
  };
  world.post(working, 0);
  assert.equal(world.work.notify, 1);
  assert.equal(world.alarms.get(CARD.sessionId), working.quietAtMs);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).shown.text, CARD.text);

  world.setNow(working.quietAtMs + 1);
  const result = world.post(working, 0);
  assert.equal(result.skipped, false);
  assert.equal(world.work.notify, 2);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).shown.text, working.quietText);
  assert.equal(world.alarms.has(CARD.sessionId), false);
});

test('quiet-alarm delivery and restore always redraw even for identical cards', () => {
  const world = createWorld();
  const working = {
    ...CARD,
    quietAtMs: 1_700_000_100_000,
    quietWhenMs: 1_700_000_000_000,
    quietText: 'Quiet for a while',
  };
  world.post(working, 0);
  const notifyAfterPost = world.work.notify;
  world.setNow(working.quietAtMs + 1);
  world.postQuiet(CARD.sessionId, working.quietAtMs);
  assert.equal(world.work.notify, notifyAfterPost + 1);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).shown.text, working.quietText);

  const notifyAfterQuiet = world.work.notify;
  world.restore(CARD.sessionId);
  assert.equal(world.work.notify, notifyAfterQuiet + 1);
});

test('terminal posts always run with timeout and finishedUntil semantics', () => {
  const world = createWorld();
  const result = world.post(CARD, 60_000);
  assert.equal(result.skipped, false);
  const stored = JSON.parse(world.prefs.get(sessionKey(CARD.sessionId)));
  assert.equal(stored.finishedUntil, 1_700_000_000_000 + 60_000);
  assert.equal(world.notifications.get(tagOf(CARD.sessionId)).timeoutMs, 60_000);
  const before = world.work.notify;
  assert.equal(world.post(CARD, 60_000).skipped, false);
  assert.equal(world.work.notify, before + 1);
});

test('a missing or older active notification prevents skipping', () => {
  const world = createWorld();
  world.post(CARD, 0);
  world.deleteNotification(CARD.sessionId);
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.notify, 2);

  world.replaceNotification(CARD.sessionId, 'older-post-nonce');
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.notify, 3);
});

test('promotion capability and notification availability changes take the full path', () => {
  const world = createWorld();
  world.post(CARD, 0);
  world.setPromotionCapable(true);
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.notify, 2);
  world.setPromotionCapable(false);
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.notify, 3);

  world.setNotificationAvailable(false);
  const beforeAbandon = world.work.abandon;
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.abandon, beforeAbandon + 1);
  world.setNotificationAvailable(true);
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.notify, 4);
});

test('failed posts, refused commits and cancelled records force a full repost', () => {
  const world = createWorld();
  world.post(CARD, 0);
  const failedCard = { ...CARD, text: 'Changed before failure' };
  world.setNotifyThrows(true);
  assert.throws(() => world.post(failedCard, 0), /notify failed/);
  world.setNotifyThrows(false);
  assert.equal(world.post(failedCard, 0).skipped, false);
  const afterFailure = world.work.notify;
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.notify, afterFailure + 1);

  const uncommittedCard = { ...CARD, text: 'Refused commit' };
  world.setCommitResult(false);
  assert.equal(world.post(uncommittedCard, 0).skipped, false);
  world.setCommitResult(true);
  const before = world.work.notify;
  assert.equal(world.post(uncommittedCard, 0).skipped, false);
  assert.equal(world.work.notify, before + 1);

  world.cancel(CARD.sessionId);
  assert.equal(world.post(CARD, 0).skipped, false);
});

test('success records expire monotonically and evict beyond the bounded capacity', () => {
  const world = createWorld();
  world.post(CARD, 0);
  assert.equal(world.post(CARD, 0).skipped, true);
  world.advanceElapsed(TTL_MS);
  assert.equal(world.post(CARD, 0).skipped, false);

  const worldTwo = createWorld();
  for (let index = 0; index < MAX_RECORDS + 1; index += 1) {
    worldTwo.post({ ...CARD, sessionId: `evict-${index}` }, 0);
  }
  const before = worldTwo.work.notify;
  assert.equal(worldTwo.post({ ...CARD, sessionId: 'evict-0' }, 0).skipped, false);
  assert.equal(worldTwo.work.notify, before + 1);
  assert.equal(worldTwo.post({ ...CARD, sessionId: `evict-${MAX_RECORDS}` }, 0).skipped, true);
});

test('legacy cleanup runs on the first post and is not repeated by identical skips', () => {
  const world = createWorld();
  world.post(CARD, 0);
  const cleanup = world.work.legacyCleanup;
  assert.equal(cleanup, 1);
  assert.equal(world.post(CARD, 0).skipped, true);
  assert.equal(world.work.legacyCleanup, cleanup);
  world.prefs.delete(legacyKey(CARD.sessionId));
  assert.equal(world.post(CARD, 0).skipped, false);
  assert.equal(world.work.legacyCleanup, cleanup + 1);
});

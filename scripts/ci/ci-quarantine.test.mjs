import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { wiringCommand } from '../ci-wiring-suites.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_QUARANTINE_DAYS = 7;
const FUTURE_ADDED_AT_GRACE_MS = 5 * 60 * 1000;
const REQUIRED_FIELDS = ['testFile', 'owner', 'issueOrWorkItemId', 'addedAt', 'expiresAt'];

export function validateQuarantineConfig(config, { now = Date.now() } = {}) {
  const errors = [];
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    return ['config must be an object'];
  }
  if (config.version !== 1)
    errors.push(`version must be 1 (got ${JSON.stringify(config.version)})`);
  if (!Array.isArray(config.entries)) {
    return [...errors, 'entries must be an array'];
  }
  config.entries.forEach((entry, index) => {
    const label = `entries[${index}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${label} must be an object`);
      return;
    }
    for (const field of REQUIRED_FIELDS) {
      if (typeof entry[field] !== 'string' || entry[field].trim().length === 0) {
        errors.push(`${label}.${field} must be a non-empty string`);
      }
    }
    const parseStrictIsoUtc = value => {
      if (typeof value !== 'string') return Number.NaN;
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/.exec(value);
      if (!m) return Number.NaN;
      const ms = Date.parse(value);
      if (Number.isNaN(ms)) return Number.NaN;
      const d = new Date(ms);
      if (
        d.getUTCFullYear() !== Number(m[1]) ||
        d.getUTCMonth() + 1 !== Number(m[2]) ||
        d.getUTCDate() !== Number(m[3])
      ) {
        return Number.NaN;
      }
      return ms;
    };
    const addedAt = parseStrictIsoUtc(entry.addedAt);
    const expiresAt = parseStrictIsoUtc(entry.expiresAt);
    if (typeof entry.addedAt === 'string' && Number.isNaN(addedAt)) {
      errors.push(`${label}.addedAt must be a valid ISO date`);
    }
    if (typeof entry.expiresAt === 'string' && Number.isNaN(expiresAt)) {
      errors.push(`${label}.expiresAt must be a valid ISO date`);
    }
    if (!Number.isNaN(addedAt) && !Number.isNaN(expiresAt)) {
      if (addedAt > now + FUTURE_ADDED_AT_GRACE_MS) {
        errors.push(`${label}.addedAt must not be in the future`);
      }
      if (expiresAt < addedAt) {
        errors.push(`${label}.expiresAt must not be before addedAt`);
      }
      if (expiresAt > addedAt + MAX_QUARANTINE_DAYS * DAY_MS) {
        errors.push(`${label}.expiresAt must be at most ${MAX_QUARANTINE_DAYS} days after addedAt`);
      }
      if (expiresAt < now) {
        errors.push(`${label}.expiresAt is expired`);
      }
    }
  });
  return errors;
}

function configUrl() {
  return new URL('../../config/ci-quarantine.json', import.meta.url);
}

test('config/ci-quarantine.json has a valid empty or guarded quarantine list', () => {
  const config = JSON.parse(readFileSync(configUrl(), 'utf8'));
  assert.deepEqual(validateQuarantineConfig(config, { now: Date.now() }), []);
  assert.equal(config.version, 1);
  assert.ok(Array.isArray(config.entries));
});

test('quarantine entries require ownership, work item, and at most seven days', () => {
  const now = Date.parse('2026-12-23T00:00:00.000Z');
  const valid = {
    version: 1,
    entries: [
      {
        testFile: 'apps/web/src/flaky.test.ts',
        owner: 'platform-ci',
        issueOrWorkItemId: 'KILO-1234',
        addedAt: '2026-12-20T00:00:00.000Z',
        expiresAt: '2026-12-27T00:00:00.000Z',
      },
    ],
  };
  assert.deepEqual(validateQuarantineConfig(valid, { now }), []);

  for (const field of REQUIRED_FIELDS) {
    const missing = structuredClone(valid);
    delete missing.entries[0][field];
    assert.ok(
      validateQuarantineConfig(missing, { now }).some(error => error.includes(field)),
      `missing ${field} must fail`
    );
  }

  const tooLong = structuredClone(valid);
  tooLong.entries[0].expiresAt = '2026-12-27T00:00:00.001Z';
  assert.ok(
    validateQuarantineConfig(tooLong, { now }).some(error => error.includes('at most 7 days'))
  );

  const expired = structuredClone(valid);
  expired.entries[0].expiresAt = '2026-12-22T23:59:59.000Z';
  assert.ok(validateQuarantineConfig(expired, { now }).some(error => error.includes('expired')));

  const futureAddedAt = structuredClone(valid);
  futureAddedAt.entries[0].addedAt = '2026-12-24T00:00:00.000Z';
  futureAddedAt.entries[0].expiresAt = '2026-12-26T00:00:00.000Z';
  assert.ok(
    validateQuarantineConfig(futureAddedAt, { now }).some(error =>
      error.includes('must not be in the future')
    ),
    'future addedAt must not bypass the seven-day cap'
  );

  assert.ok(
    validateQuarantineConfig({ version: 2, entries: [] }, { now }).some(error =>
      error.includes('version')
    )
  );
});

test('the quarantine guard suite is registered in the shared ci-wiring command', () => {
  assert.ok(wiringCommand.includes('scripts/ci/ci-quarantine.test.mjs'));
  assert.ok(wiringCommand.includes('scripts/ci/run-with-flake-telemetry.test.mjs'));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  computeBackfillDisplayName,
  directoryUserEmails,
  directoryUserFullName,
  parseCliArgs,
  planDisplayNameBackfill,
} from './backfill-workos-display-names.ts';

test('computeBackfillDisplayName upgrades email local-part, empty, and @-containing names', () => {
  assert.equal(
    computeBackfillDisplayName('ddupeyron', 'Denis Dupeyron', 'ddupeyron@anaconda.com'),
    'Denis Dupeyron'
  );
  assert.equal(
    computeBackfillDisplayName('oprice', 'Owen Price', 'oprice@anaconda.com'),
    'Owen Price'
  );
  assert.equal(
    computeBackfillDisplayName('gjennings', 'Greg Jennings', 'gjennings@anaconda.com'),
    'Greg Jennings'
  );
  assert.equal(
    computeBackfillDisplayName(
      'ddupeyron@anaconda.com',
      'Denis Dupeyron',
      'ddupeyron@anaconda.com'
    ),
    'Denis Dupeyron'
  );
  assert.equal(
    computeBackfillDisplayName('   ', 'Martin Chilvers', 'mchilvers@anaconda.com'),
    'Martin Chilvers'
  );
});

test('computeBackfillDisplayName preserves existing real display names', () => {
  assert.equal(
    computeBackfillDisplayName('Kyle Kelley', 'Kyle R. Kelley', 'kkelley@anaconda.com'),
    null
  );
  assert.equal(
    computeBackfillDisplayName('Denis Dupeyron', 'Denis Dupeyron', 'ddupeyron@anaconda.com'),
    null
  );
});

test('computeBackfillDisplayName refuses unsearchable, local-part, or handle-only replacements', () => {
  assert.equal(
    computeBackfillDisplayName('ddupeyron', 'ddupeyron@anaconda.com', 'ddupeyron@anaconda.com'),
    null
  );
  assert.equal(
    computeBackfillDisplayName('ddupeyron', 'ddupeyron', 'ddupeyron@anaconda.com'),
    null
  );
  assert.equal(
    computeBackfillDisplayName('ddupeyron', 'duh-nee', 'ddupeyron@anaconda.com', 'duh-nee'),
    null
  );
});

test('directoryUserFullName and directoryUserEmails extract clean values', () => {
  assert.equal(
    directoryUserFullName({ id: 'du_1', first_name: ' Denis ', last_name: ' Dupeyron ' }),
    'Denis Dupeyron'
  );
  assert.deepEqual(
    directoryUserEmails({
      id: 'du_1',
      email: 'DDUPEYRON@anaconda.com',
      emails: [{ primary: true, value: 'ddupeyron@anaconda.com' }, { value: 'alias@anaconda.com' }],
    }),
    ['ddupeyron@anaconda.com', 'alias@anaconda.com']
  );
});

test('planDisplayNameBackfill matches by external_id first, then org-scoped email, and skips safely', () => {
  const existing = [
    {
      id: 'user-denis',
      externalId: 'directory_user_denis',
      email: 'ddupeyron@anaconda.com',
      normalizedEmail: 'ddupeyron@anaconda.com',
      displayName: 'ddupeyron',
    },
    {
      id: 'user-owen',
      externalId: null,
      email: 'oprice@anaconda.com',
      normalizedEmail: 'oprice@anaconda.com',
      displayName: 'oprice',
    },
    {
      id: 'user-kyle',
      externalId: 'directory_user_kyle',
      email: 'kkelley@anaconda.com',
      normalizedEmail: 'kkelley@anaconda.com',
      displayName: 'Kyle Kelley',
    },
    {
      id: 'user-dup-1',
      externalId: null,
      email: 'dup@anaconda.com',
      normalizedEmail: 'dup@anaconda.com',
      displayName: 'dup',
    },
    {
      id: 'user-dup-2',
      externalId: null,
      email: 'DUP@anaconda.com',
      normalizedEmail: 'dup@anaconda.com',
      displayName: 'dup',
    },
  ];

  const dirUsers = [
    {
      id: 'directory_user_denis',
      first_name: 'Denis',
      last_name: 'Dupeyron',
      email: 'ddupeyron@anaconda.com',
      state: 'active',
    },
    {
      id: 'directory_user_owen',
      first_name: 'Owen',
      last_name: 'Price',
      email: 'oprice@anaconda.com',
      state: 'active',
    },
    {
      id: 'directory_user_kyle',
      first_name: 'Kyle',
      last_name: 'Kelley',
      email: 'kkelley@anaconda.com',
      state: 'active',
    },
    {
      id: 'directory_user_suspended',
      first_name: 'Suspended',
      last_name: 'User',
      email: 'suspended@anaconda.com',
      state: 'suspended',
    },
    {
      id: 'directory_user_noname',
      first_name: '',
      last_name: '',
      email: 'noname@anaconda.com',
      state: 'active',
    },
    {
      id: 'directory_user_missing',
      first_name: 'Missing',
      last_name: 'Person',
      email: 'missing@anaconda.com',
      state: 'active',
    },
    {
      id: 'directory_user_dup',
      first_name: 'Duplicate',
      last_name: 'Account',
      email: 'dup@anaconda.com',
      state: 'active',
    },
  ];

  const plan = planDisplayNameBackfill(dirUsers, existing);
  assert.equal(plan.scanned, 7);
  assert.equal(plan.skippedInactive, 1);
  assert.equal(plan.skippedNoCandidate, 1);
  assert.equal(plan.skippedUnmatched, 1);
  assert.equal(plan.skippedAmbiguous, 1);
  assert.equal(plan.skippedAlreadyNamed, 1);
  assert.deepEqual(plan.updates, [
    {
      userId: 'user-denis',
      directoryUserId: 'directory_user_denis',
      previousName: 'ddupeyron',
      nextName: 'Denis Dupeyron',
      matchedBy: 'external_id',
    },
    {
      userId: 'user-owen',
      directoryUserId: 'directory_user_owen',
      previousName: 'oprice',
      nextName: 'Owen Price',
      matchedBy: 'email',
    },
  ]);

  const limited = planDisplayNameBackfill(dirUsers, existing, 1);
  assert.equal(limited.updates.length, 1);
});

test('parseCliArgs defaults to dry-run and parses flags', () => {
  assert.deepEqual(parseCliArgs([]), {
    apply: false,
    verbose: false,
    organizationIds: [],
    directoryIds: [],
    limit: null,
  });
  assert.deepEqual(
    parseCliArgs([
      '--apply',
      '--verbose',
      '--organization',
      '30f1620a-4aad-4456-bf4d-550f335e6f55',
      '--directory',
      'directory_123',
      '--limit',
      '25',
    ]),
    {
      apply: true,
      verbose: true,
      organizationIds: ['30f1620a-4aad-4456-bf4d-550f335e6f55'],
      directoryIds: ['directory_123'],
      limit: 25,
    }
  );
  assert.throws(() => parseCliArgs(['--limit', '0']), /positive integer/);
  assert.throws(() => parseCliArgs(['--bogus']), /Unknown argument/);
});

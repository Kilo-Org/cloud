jest.mock('./hash-key', () => ({
  ANTHROPIC_USER_PROFILE_HASH_KEY_NAME: 'ANTHROPIC_USER_PROFILE_HASH_KEY',
  readAnthropicUserProfileHashKey: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  getClaudeOperatorClient: jest.fn(),
}));

import { describe, expect, it } from '@jest/globals';
import { getClaudeOperatorClient } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import {
  anthropicUserProfileCreateParams,
  anthropicUserProfileEmailHash,
  anthropicUserProfileReferenceId,
  createAnthropicUserProfile,
} from './api';
import { readAnthropicUserProfileHashKey } from './hash-key';

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);

describe('anthropicUserProfileCreateParams', () => {
  it('registers a user as a passthrough individual without a name or raw ID', () => {
    const params = anthropicUserProfileCreateParams(
      {
        kind: 'user',
        userId: 'oauth/github:1',
        email: ' Person@Example.com ',
        createdAt: '2026-04-29 01:16:12.945+00',
        country: 'NL',
      },
      KEY
    );
    expect(params).toEqual({
      access_type: 'passthrough',
      metadata: { kilo_source: 'ai_gateway', kilo_entity: 'user' },
      external_user_details: {
        reference_id: expect.stringMatching(/^[0-9a-f]{64}$/),
        entity_type: 'individual',
        account_status: 'active',
        onboarded_at: '2026-04-29T01:16:12.945Z',
        email_hash: anthropicUserProfileEmailHash(KEY, 'person@example.com'),
        country: 'NL',
      },
    });
    expect(params.name).toBeUndefined();
    expect(JSON.stringify(params)).not.toContain('github');
  });

  it('normalizes the email before hashing it', () => {
    const hash = anthropicUserProfileEmailHash(KEY, ' Person@Example.com ');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(anthropicUserProfileEmailHash(KEY, 'person@example.com'));
    expect(hash).not.toBe(anthropicUserProfileEmailHash(KEY, 'other@example.com'));
  });

  it('matches pinned hashes', () => {
    // A different value means new profiles stop matching existing ones at Anthropic.
    expect(anthropicUserProfileEmailHash(KEY, ' Person@Example.com ')).toBe(
      'b568d18ab0765173260a1ec56b7513a48d12e25d8aaf9093dadba77fb3a3a0f7'
    );
    expect(
      anthropicUserProfileReferenceId(KEY, {
        kind: 'user',
        userId: 'oauth/github:1',
        email: 'person@example.com',
        createdAt: '2026-04-29T01:16:12.945Z',
        country: null,
      })
    ).toBe('5078d1c3de88e62a2bc45d6f75210c60d5e161a369cbd533406a5b3527b2999c');
    expect(
      anthropicUserProfileReferenceId(KEY, {
        kind: 'organization',
        organizationId: 'org-id',
        name: 'Acme',
        createdAt: '2026-04-29T01:16:12.945Z',
      })
    ).toBe('9ca3dc576aab92abd6905756a15a892aa3931d4713785828ce0564e125f3d29a');
  });

  it('hashes with the configured key', () => {
    expect(anthropicUserProfileEmailHash(KEY, 'person@example.com')).not.toBe(
      anthropicUserProfileEmailHash(OTHER_KEY, 'person@example.com')
    );
    const user = {
      kind: 'user',
      userId: 'u',
      email: 'u',
      createdAt: '2026-04-29T01:16:12.945Z',
      country: null,
    } as const;
    expect(anthropicUserProfileReferenceId(KEY, user)).not.toBe(
      anthropicUserProfileReferenceId(OTHER_KEY, user)
    );
  });

  it('keeps reference IDs stable and apart from email hashes and other kinds', () => {
    const user = {
      kind: 'user',
      userId: 'same',
      email: 'same',
      createdAt: '2026-04-29T01:16:12.945Z',
      country: null,
    } as const;
    const organization = {
      kind: 'organization',
      organizationId: 'same',
      name: 'Acme',
      createdAt: '2026-04-29T01:16:12.945Z',
    } as const;
    const userReference = anthropicUserProfileReferenceId(KEY, user);
    expect(userReference).toBe(anthropicUserProfileReferenceId(KEY, user));
    expect(userReference).not.toBe(anthropicUserProfileReferenceId(KEY, organization));
    expect(userReference).not.toBe(anthropicUserProfileEmailHash(KEY, 'same'));
  });

  it('omits a missing or malformed country', () => {
    const details = {
      kind: 'user',
      userId: 'u',
      email: 'person@example.com',
      createdAt: '2026-04-29T01:16:12.945Z',
    } as const;
    for (const country of [null, 'XXX', 'nl', '']) {
      expect(
        anthropicUserProfileCreateParams({ ...details, country }, KEY).external_user_details
      ).not.toHaveProperty('country');
    }
  });

  it('registers an organization as a named passthrough business', () => {
    const details = {
      kind: 'organization',
      organizationId: 'org-id',
      name: 'Acme',
      createdAt: '2026-04-29T01:16:12.945Z',
    } as const;
    expect(anthropicUserProfileCreateParams(details, KEY)).toMatchObject({
      access_type: 'passthrough',
      name: 'Acme',
      external_user_details: {
        reference_id: anthropicUserProfileReferenceId(KEY, details),
        entity_type: 'business',
      },
    });
  });
});

describe('createAnthropicUserProfile', () => {
  it('creates the profile with the configured key and returns its ID', async () => {
    const create = jest.fn(async (_params: unknown) => ({ id: 'uprof_created' }));
    jest
      .mocked(getClaudeOperatorClient)
      .mockReturnValueOnce({ userProfiles: { create } } as unknown as ReturnType<
        typeof getClaudeOperatorClient
      >);
    jest.mocked(readAnthropicUserProfileHashKey).mockResolvedValueOnce(KEY);
    const details = {
      kind: 'organization',
      organizationId: 'org-id',
      name: 'Acme',
      createdAt: '2026-04-29T01:16:12.945Z',
    } as const;
    await expect(createAnthropicUserProfile(details)).resolves.toBe('uprof_created');
    expect(create).toHaveBeenCalledWith(anthropicUserProfileCreateParams(details, KEY));
  });

  it('refuses to create a profile without the hash key', async () => {
    jest.mocked(getClaudeOperatorClient).mockClear();
    jest.mocked(readAnthropicUserProfileHashKey).mockResolvedValueOnce(null);
    await expect(
      createAnthropicUserProfile({
        kind: 'organization',
        organizationId: 'org-id',
        name: 'Acme',
        createdAt: '2026-04-29T01:16:12.945Z',
      })
    ).rejects.toThrow('ANTHROPIC_USER_PROFILE_HASH_KEY is not configured');
    expect(getClaudeOperatorClient).not.toHaveBeenCalled();
  });
});

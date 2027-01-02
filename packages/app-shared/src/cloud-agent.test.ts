import { describe, expect, it } from 'vitest';
import {
  CLOUD_AGENT_PATH_ID_PREFIX_PATTERN,
  CLOUD_AGENT_SESSION_ID_PATTERN,
  CLOUD_AGENT_WORKSPACE_KIND_PATTERN,
  KILO_SESSION_ID_PREFIX,
  RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
  WORKSPACE_SESSION_ID_PREFIX,
  WORKTREE_ID_PREFIX,
} from '@kilocode/session-ingest-contracts';

import {
  CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE,
  CLOUD_AGENT_MIN_BALANCE_DOLLARS,
  CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS,
  COMPUTE_CHARGES_MAX_RANGE_DAYS,
  COMPUTE_CHARGES_MAX_RANGE_MS,
  COMPUTE_CHARGE_PAGE_SIZE,
  MEBIBYTE_BYTES,
  MEGABYTE_BYTES,
  buildCloudAgentContainerMetadata,
  cloudAgentAttachmentKey,
  cloudAgentContainerMetadataSchema,
  cloudAgentDurableObjectIdSchema,
  cloudAgentFileLabel,
  cloudAgentProviderIdentityMetadataSchema,
  computeHourlyUsdFromCentsPerSecond,
  containerCapacityForService,
  containerCapacityFromUnits,
  containerUsageMetadataSchema,
  meetsCloudAgentMinimumBalance,
  parseGitHubPrUrl,
  parseRecordedContainerCapacity,
} from './cloud-agent';

describe('cloudAgentAttachmentKey', () => {
  it('interpolates the default cloud-agent service segment without altering inputs', () => {
    expect(
      cloudAgentAttachmentKey({
        userId: 'oauth/user-1',
        messageUuid: 'message-1',
        filename: 'notes.txt',
      })
    ).toBe('oauth/user-1/cloud-agent/message-1/notes.txt');
  });

  it('keeps an explicit service segment for app-builder sessions', () => {
    expect(
      cloudAgentAttachmentKey({
        userId: 'user-1',
        messageUuid: '123e4567-e89b-12d3-a456-426614174000',
        filename: '123e4567-e89b-12d3-a456-426614174001.png',
        service: 'app-builder',
      })
    ).toBe(
      'user-1/app-builder/123e4567-e89b-12d3-a456-426614174000/123e4567-e89b-12d3-a456-426614174001.png'
    );
  });
});

describe('cloudAgentFileLabel', () => {
  it('strips a personal session workspace root', () => {
    expect(
      cloudAgentFileLabel(
        '/workspace/a7e4d40b-c28c-4df1-9a1e-f88e7eb467f1/sessions/ses_abc/README.md'
      )
    ).toBe('README.md');
  });

  it('strips an organization-scoped session workspace root', () => {
    expect(cloudAgentFileLabel('/workspace/org-1/user-1/sessions/ses_abc/src/nested/a.ts')).toBe(
      'src/nested/a.ts'
    );
  });

  it('strips a worktree workspace root', () => {
    expect(
      cloudAgentFileLabel('/workspace/user-1/worktrees/worktree_9b1deb4d/src/cli.test.ts')
    ).toBe('src/cli.test.ts');
  });

  it('strips the other generated session id prefixes', () => {
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/sess_abc/src/a.ts')).toBe('src/a.ts');
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/agent_abc/src/a.ts')).toBe('src/a.ts');
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/workspace_abc/src/a.ts')).toBe(
      'src/a.ts'
    );
  });

  it('strips the isolated container root', () => {
    expect(cloudAgentFileLabel('/workspace/app/src/a.ts')).toBe('src/a.ts');
  });

  it('strips the public session namespace without losing the file suffix', () => {
    expect(cloudAgentFileLabel('/cloud-agent/sessions/ses_abc/src/nested/a.ts')).toBe(
      'src/nested/a.ts'
    );
    expect(cloudAgentFileLabel(String.raw`\cloud-agent\sessions\ses_abc\src\a.ts`)).toBe(
      'src/a.ts'
    );
  });

  it('strips a relative session or worktree prefix', () => {
    expect(cloudAgentFileLabel('sessions/ses_abc/src/a.ts')).toBe('src/a.ts');
    expect(cloudAgentFileLabel('worktrees/worktree_9b1deb4d/src/a.ts')).toBe('src/a.ts');
  });

  it('normalizes Windows separators', () => {
    expect(
      cloudAgentFileLabel(String.raw`/workspace/user-1/sessions/ses_abc\src\nested\a.ts`)
    ).toBe('src/nested/a.ts');
  });

  it('leaves an already repo-relative path untouched', () => {
    expect(cloudAgentFileLabel('src/a.ts')).toBe('src/a.ts');
  });

  it('keeps repos named sessions or worktrees when the id segment is not a Cloud Agent id', () => {
    expect(cloudAgentFileLabel('/workspace/app/sessions/handlers/a.ts')).toBe(
      'sessions/handlers/a.ts'
    );
    expect(cloudAgentFileLabel('/workspace/app/worktrees/helpers/a.ts')).toBe(
      'worktrees/helpers/a.ts'
    );
    expect(cloudAgentFileLabel('sessions/handlers/a.ts')).toBe('sessions/handlers/a.ts');
    expect(cloudAgentFileLabel('worktrees/helpers/a.ts')).toBe('worktrees/helpers/a.ts');
  });

  it('does not treat a directory that starts with app as the container root', () => {
    expect(cloudAgentFileLabel('/workspace/application/src/a.ts')).toBe(
      '/workspace/application/src/a.ts'
    );
  });

  it('keeps the leaf of a multi-repository environment path', () => {
    expect(cloudAgentFileLabel('/workspace/web/src/a.ts')).toBe('/workspace/web/src/a.ts');
    expect(cloudAgentFileLabel('/workspace/web/src/a.ts')).toContain('web/src/a.ts');
    expect(cloudAgentFileLabel('/workspace/api/x')).toContain('api/x');
  });

  it('does not relabel paths outside a session directory', () => {
    expect(cloudAgentFileLabel('/workspace')).toBe('/workspace');
    expect(cloudAgentFileLabel('/workspace/user-1/.cache/x')).toBe('/workspace/user-1/.cache/x');
    expect(cloudAgentFileLabel('/workspace/tmp/x')).toBe('/workspace/tmp/x');
  });

  it('labels workspace roots as the repo root', () => {
    expect(cloudAgentFileLabel('/workspace/user-1/sessions/ses_abc')).toBe('.');
    expect(cloudAgentFileLabel('/workspace/org-1/user-1/worktrees/worktree_9b1deb4d')).toBe('.');
    expect(cloudAgentFileLabel('/workspace/app')).toBe('.');
    expect(cloudAgentFileLabel('sessions/ses_abc')).toBe('.');
    expect(cloudAgentFileLabel('/cloud-agent/sessions/ses_abc')).toBe('.');
    expect(cloudAgentFileLabel('/cloud-agent/sessions/ses_abc/')).toBe('.');
  });

  it('leaves a path outside a cloud workspace untouched', () => {
    expect(cloudAgentFileLabel('/Users/me/project/src/a.ts')).toBe('/Users/me/project/src/a.ts');
  });

  it('derives path stripping from the canonical cloud agent id prefixes', () => {
    expect(KILO_SESSION_ID_PREFIX).toBe('ses_');
    expect(RETIRED_CLOUD_AGENT_SESSION_PREFIXES).toEqual(['sess_', 'agent_']);
    expect(WORKSPACE_SESSION_ID_PREFIX).toBe('workspace_');
    expect(WORKTREE_ID_PREFIX).toBe('worktree_');
    expect(CLOUD_AGENT_WORKSPACE_KIND_PATTERN).toBe('(?:sessions|worktrees)');
    expect(CLOUD_AGENT_PATH_ID_PREFIX_PATTERN).toBe('(?:ses_|sess_|agent_|workspace_|worktree_)');
    expect(CLOUD_AGENT_SESSION_ID_PATTERN).toMatch(/^workspace_\[0-9a-f\]/);

    const uuid = '12345678-1234-4234-8234-123456789abc';
    expect(
      cloudAgentFileLabel(
        `/workspace/user-1/sessions/${WORKSPACE_SESSION_ID_PREFIX}${uuid}/src/a.ts`
      )
    ).toBe('src/a.ts');
    expect(
      cloudAgentFileLabel(`/workspace/user-1/worktrees/${WORKTREE_ID_PREFIX}${uuid}/src/a.ts`)
    ).toBe('src/a.ts');
  });
});

describe('Compute charges maximum range contract', () => {
  it('derives the millisecond limit from the canonical day count', () => {
    expect(COMPUTE_CHARGES_MAX_RANGE_DAYS).toBe(366);
    expect(COMPUTE_CHARGES_MAX_RANGE_MS).toBe(31_622_400_000);
  });
});

describe('Compute billing contract', () => {
  it('exposes the canonical charge page size', () => {
    expect(COMPUTE_CHARGE_PAGE_SIZE).toBe(100);
  });

  it('converts cents per second to USD per hour using 36', () => {
    expect(computeHourlyUsdFromCentsPerSecond(0)).toBe(0);
    expect(computeHourlyUsdFromCentsPerSecond(10)).toBe(360);
    expect(computeHourlyUsdFromCentsPerSecond(2.5)).toBe(90);
  });
});

describe('Cloud Agent minimum balance contract', () => {
  it('derives the microdollar floor and refusal message from the dollar threshold', () => {
    expect(CLOUD_AGENT_MIN_BALANCE_DOLLARS).toBe(1);
    expect(CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS).toBe(1_000_000);
    expect(CLOUD_AGENT_INSUFFICIENT_CREDITS_MESSAGE).toBe(
      'Insufficient credits: $1 minimum required'
    );
  });

  it('admits the threshold exactly and refuses below it', () => {
    expect(meetsCloudAgentMinimumBalance(CLOUD_AGENT_MIN_BALANCE_DOLLARS)).toBe(true);
    expect(meetsCloudAgentMinimumBalance(CLOUD_AGENT_MIN_BALANCE_DOLLARS - 0.01)).toBe(false);
  });
});

describe('parseGitHubPrUrl', () => {
  it('parses HTTP(S) PR URLs with subpaths, query strings, fragments and slash', () => {
    expect(parseGitHubPrUrl('https://GitHub.com/Kilo/repo/pull/42')).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
    expect(parseGitHubPrUrl('http://www.github.com/Kilo/repo/pull/42/files')).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
    expect(
      parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42?diff=split#discussion_r1')
    ).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
    expect(parseGitHubPrUrl('https://github.com/Kilo/repo/pull/42/')).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
  });

  it('parses SSH PR URLs', () => {
    expect(parseGitHubPrUrl('git@github.com:Kilo/repo/pull/42')).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
    expect(parseGitHubPrUrl('ssh://git@github.com/Kilo/repo/pull/42')).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
    expect(parseGitHubPrUrl('ssh://git@github.com:22/Kilo/repo/pull/42/files')).toEqual({
      owner: 'Kilo',
      repo: 'repo',
      number: 42,
    });
  });

  it('validates owner and repo names and rejects dot segments', () => {
    expect(parseGitHubPrUrl('https://github.com/my-org/a-b_c.d/pull/1')).toEqual({
      owner: 'my-org',
      repo: 'a-b_c.d',
      number: 1,
    });
    expect(parseGitHubPrUrl('https://github.com/acme.corp/repo/pull/42')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/my_org/repo/pull/42')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/owner/../pull/5')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/./repo/pull/5')).toBeNull();
    expect(parseGitHubPrUrl('git@github.com:owner/../pull/5')).toBeNull();
    expect(parseGitHubPrUrl('git@github.com:owner/./pull/5')).toBeNull();
  });

  it('requires a strict positive decimal PR number', () => {
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/42e1')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/0x10')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/+42')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/42.')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/0')).toBeNull();
  });

  it('rejects non-PR URLs, non-GitHub hosts and malformed input', () => {
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/issues/42')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/tree/main')).toBeNull();
    expect(parseGitHubPrUrl('https://gitlab.com/kilo/repo/pull/42')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/repo/pull/abc')).toBeNull();
    expect(parseGitHubPrUrl('https://github.com/kilo/re po/pull/42')).toBeNull();
    expect(parseGitHubPrUrl('not-a-url')).toBeNull();
    expect(parseGitHubPrUrl('')).toBeNull();
  });
});

describe('container usage metadata contracts', () => {
  it('rejects whitespace-only and oversized durable object ids and trims padded ids', () => {
    expect(cloudAgentDurableObjectIdSchema.safeParse('   ').success).toBe(false);
    expect(cloudAgentDurableObjectIdSchema.safeParse('x'.repeat(257)).success).toBe(false);
    expect(cloudAgentDurableObjectIdSchema.parse('  do-123  ')).toBe('do-123');
  });

  it('keeps legacy provider metadata passthrough while telemetry requires string capacity fields', () => {
    expect(
      cloudAgentProviderIdentityMetadataSchema.safeParse({
        durable_object_id: 'do-1',
        vcpu: 4,
        memory_mib: { legacy: true },
      }).success
    ).toBe(true);
    expect(
      cloudAgentContainerMetadataSchema.safeParse({
        durable_object_id: 'do-1',
        vcpu: 4,
      }).success
    ).toBe(false);
  });

  it('builds producer metadata that validates and round-trips through recorded capacity parsing', () => {
    const metadata = buildCloudAgentContainerMetadata({
      containerClass: 'SandboxContainersStandard4',
      durableObjectId: 'do-1',
      capacity: { vcpu: 4, memoryMiB: 12_288, diskMB: 20_000 },
      origin: '',
    });
    expect(metadata).toEqual({
      container_class: 'SandboxContainersStandard4',
      durable_object_id: 'do-1',
      vcpu: '4',
      memory_mib: '12288',
      disk_mb: '20000',
    });
    expect(containerUsageMetadataSchema.safeParse(metadata).success).toBe(true);
    expect(cloudAgentContainerMetadataSchema.safeParse(metadata).success).toBe(true);
    expect(parseRecordedContainerCapacity(metadata)).toEqual({
      vcpu: 4,
      memoryBytes: 12_288 * MEBIBYTE_BYTES,
      diskBytes: 20_000 * MEGABYTE_BYTES,
    });
  });

  it('converts units with binary MiB and decimal MB and rejects invalid values', () => {
    expect(containerCapacityFromUnits({ vcpu: 2, memoryMiB: 8_192, diskMB: 16_000 })).toEqual({
      vcpu: 2,
      memoryBytes: 8_192 * MEBIBYTE_BYTES,
      diskBytes: 16_000 * MEGABYTE_BYTES,
    });
    expect(containerCapacityFromUnits({ vcpu: 2, memoryMiB: 8_192, diskMB: 16_000 })).toEqual(
      containerCapacityForService('cloud-agent-next-sandbox-containers-standard3')
    );

    for (const invalid of [
      { vcpu: 0, memoryMiB: 1, diskMB: 1 },
      { vcpu: 1, memoryMiB: -1, diskMB: 1 },
      { vcpu: 1, memoryMiB: 1, diskMB: 1.5 },
      { vcpu: 1, memoryMiB: Number.NaN, diskMB: 1 },
    ]) {
      expect(containerCapacityFromUnits(invalid)).toBeNull();
    }

    for (const invalid of [
      undefined,
      null,
      {},
      { vcpu: '0', memory_mib: '1', disk_mb: '1' },
      { vcpu: '1', memory_mib: '-1', disk_mb: '1' },
      { vcpu: '1', memory_mib: '1', disk_mb: '1.5' },
      { vcpu: '1', memory_mib: 'NaN', disk_mb: '1' },
    ]) {
      expect(parseRecordedContainerCapacity(invalid)).toBeNull();
    }
  });

  it('enforces container usage metadata entry count limits', () => {
    expect(containerUsageMetadataSchema.safeParse({}).success).toBe(true);
    const tooMany = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`k${index}`, 'v'])
    );
    expect(containerUsageMetadataSchema.safeParse(tooMany).success).toBe(false);
  });
});

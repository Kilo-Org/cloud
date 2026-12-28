import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types.js';
import { matchesActiveEgressPolicy } from '../../sandbox-control/egress-policy.js';
import { readProviderPinJson } from './allocation-store.js';
import { pinFromInput, readProviderPin, type EnsureAllocationInput } from './provider-pin.js';

vi.mock('./allocation-store.js', () => ({ readProviderPinJson: vi.fn() }));

const sandboxId = `ses-${'a'.repeat(48)}`;
const env = { WORKER_URL: 'https://cloud-agent.example.test' } as Env;
const input = {
  provider: 'cloudflare-containers',
  isolatedReadOnlyRepository: 'Acme/Repo',
} satisfies EnsureAllocationInput;
const db = {} as Parameters<typeof readProviderPin>[0];

describe('isolated repository provider pin', () => {
  it('pins the exact repository to the managed allocation and re-validates it on read', async () => {
    const pin = pinFromInput({ sandboxId, env }, input);
    expect(pin).toMatchObject({
      provider: 'cloudflare-containers',
      allocationName: sandboxId,
      isolatedReadOnlyRepository: 'Acme/Repo',
    });
    expect(pin.sandboxKind).toBeUndefined();
    expect(pin.egressAllowlist).toBeUndefined();
    vi.mocked(readProviderPinJson).mockResolvedValueOnce(JSON.stringify(pin));
    await expect(readProviderPin(db, sandboxId)).resolves.toMatchObject(pin);
    expect(matchesActiveEgressPolicy({ env, stored: pin, selected: pin, request: undefined })).toBe(
      true
    );
    expect(
      matchesActiveEgressPolicy({ env, stored: pin, selected: undefined, request: undefined })
    ).toBe(false);
    expect(
      matchesActiveEgressPolicy({
        env,
        stored: pin,
        selected: { ...pin, isolatedReadOnlyRepository: 'Acme/Other' },
        request: undefined,
      })
    ).toBe(false);
  });

  it.each([
    { provider: 'aws-ec2' },
    { allocationName: 'another-allocation' },
    { isolatedReadOnlyRepository: 'https://github.com/Acme/Repo' },
    { egressMode: 'allowlist', egressAllowlist: ['other.example'] },
    { egressMode: 'unrestricted' },
    { egressAudit: true },
  ] satisfies Partial<EnsureAllocationInput>[])(
    'rejects incompatible allocation input %j',
    override => {
      expect(() => pinFromInput({ sandboxId, env }, { ...input, ...override })).toThrow(
        'invalid or unsupported'
      );
    }
  );

  it('rejects an isolated repository pin for a placed sandbox key', () => {
    const placed = `sbx-${'a'.repeat(48)}`;
    expect(() =>
      pinFromInput({ sandboxId: placed, env }, { ...input, sandboxKind: 'isolated' })
    ).toThrow('invalid or unsupported');
  });

  it.each([
    { provider: 'aws-ec2' },
    { sandboxKind: 'isolated' },
    { allocationName: 'another-allocation' },
    { isolatedReadOnlyRepository: null },
    { egressAllowlist: ['other.example'] },
    { egressAudit: true },
  ])('rejects incompatible persisted pin %j', async override => {
    const pin = pinFromInput({ sandboxId, env }, input);
    vi.mocked(readProviderPinJson).mockResolvedValueOnce(JSON.stringify({ ...pin, ...override }));
    await expect(readProviderPin(db, sandboxId)).rejects.toThrow('invalid or unsupported');
  });
});

describe('egress provider pin eligibility', () => {
  it.each([
    { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'] },
    { egressAudit: true },
  ])('accepts a legacy isolated egress pin and re-validates it on read: %j', async policy => {
    const pin = pinFromInput({ sandboxId, env }, { provider: 'cloudflare-containers', ...policy });
    vi.mocked(readProviderPinJson).mockResolvedValueOnce(JSON.stringify(pin));
    await expect(readProviderPin(db, sandboxId)).resolves.toMatchObject(pin);
  });

  it.each([
    {
      sandboxId: `sbx-${'a'.repeat(48)}`,
      input: { sandboxKind: 'code-review' as const, egressAudit: true },
    },
    {
      sandboxId: `usr-${'b'.repeat(48)}`,
      input: { egressMode: 'allowlist' as const, egressAllowlist: ['example.com'] },
    },
    {
      sandboxId,
      input: {
        provider: 'cloudflare' as const,
        egressMode: 'allowlist' as const,
        egressAllowlist: ['example.com'],
      },
    },
  ])('rejects an egress request on a non-isolated placement: %j', ({ sandboxId: key, input }) => {
    expect(() => pinFromInput({ sandboxId: key, env }, input)).toThrow('invalid or unsupported');
  });
});

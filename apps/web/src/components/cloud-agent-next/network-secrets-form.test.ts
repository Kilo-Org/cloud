import { describe, expect, it } from '@jest/globals';
import type { NetworkSecretChange } from '@kilocode/worker-utils/network-secrets';
import {
  emptyNetworkSecretForm,
  hasPendingNetworkSecret,
  buildNetworkSecretChanges,
  draftAfterFailedSave,
  networkSecretSaveFailureMessage,
  saveNetworkSecretChanges,
  validateNetworkSecretForm,
} from './network-secrets-form';

describe('network secret form state', () => {
  it('blocks an outer save for every unsubmitted form field', () => {
    expect(hasPendingNetworkSecret(emptyNetworkSecretForm)).toBe(false);
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, key: 'NPM_TOKEN' })).toBe(true);
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, secret: 'synthetic-value' })).toBe(
      true
    );
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, domains: 'example.com' })).toBe(
      true
    );
    expect(hasPendingNetworkSecret({ ...emptyNetworkSecretForm, replacing: true })).toBe(true);
  });
  it('keeps a saved value unchanged until an explicit replacement or deletion', () => {
    const saved = [
      {
        key: 'NPM_TOKEN',
        allowedHosts: ['npm.pkg.github.com'],
        locations: ['header'] as ['header'],
      },
    ];
    expect(buildNetworkSecretChanges(saved, saved)).toEqual([]);
    expect(buildNetworkSecretChanges(saved, [])).toEqual([{ key: 'NPM_TOKEN', delete: true }]);
  });
  it('applies every change after a failure and retries only the failed change', async () => {
    const locations: ['header'] = ['header'];
    const saved = [{ key: 'OLD_TOKEN', allowedHosts: ['old.example.com'], locations }];
    const draft = [
      { key: 'NEW_TOKEN', allowedHosts: ['new.example.com'], locations, value: 'synthetic-new' },
      { key: 'API_KEY', allowedHosts: ['api.example.com'], locations, value: 'synthetic-api' },
    ];
    const applied: string[] = [];
    const failures = await saveNetworkSecretChanges(
      buildNetworkSecretChanges(saved, draft),
      async change => {
        applied.push(change.key);
        if (change.key === 'NEW_TOKEN') throw new Error('Profiles are limited to 50 variables');
      }
    );

    expect(applied).toEqual(['OLD_TOKEN', 'NEW_TOKEN', 'API_KEY']);
    expect(failures).toEqual([
      { key: 'NEW_TOKEN', message: 'Profiles are limited to 50 variables' },
    ]);
    expect(networkSecretSaveFailureMessage(failures, 3)).toBe(
      'Could not save NEW_TOKEN: Profiles are limited to 50 variables. Your other changes were saved.'
    );

    const savedAfter = [{ key: 'API_KEY', allowedHosts: ['api.example.com'], locations }];
    expect(buildNetworkSecretChanges(savedAfter, draftAfterFailedSave(draft, failures))).toEqual([
      { key: 'NEW_TOKEN', allowedHosts: ['new.example.com'], locations, value: 'synthetic-new' },
    ]);
  });
  it('saves concurrently, deletes before upserts, and keeps failure order', async () => {
    const locations: ['header'] = ['header'];
    const changes: NetworkSecretChange[] = [
      { key: 'DELETE_A', delete: true },
      { key: 'DELETE_B', delete: true },
      { key: 'NEW_A', allowedHosts: ['a.example.com'], locations, value: 'synthetic-a' },
      { key: 'NEW_B', allowedHosts: ['b.example.com'], locations, value: 'synthetic-b' },
      { key: 'NEW_C', allowedHosts: ['c.example.com'], locations, value: 'synthetic-c' },
    ];
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    const started: string[] = [];
    const pending = new Map<string, () => void>();
    let active = 0;
    let maxActive = 0;
    let completedDeletes = 0;
    let upsertStartedBeforeDeletesFinished = false;

    const failuresPromise = saveNetworkSecretChanges(
      changes,
      change =>
        new Promise<void>((resolve, reject) => {
          started.push(change.key);
          active += 1;
          maxActive = Math.max(maxActive, active);
          const isDelete = 'delete' in change;
          if (!isDelete && completedDeletes < 2) upsertStartedBeforeDeletesFinished = true;
          pending.set(change.key, () => {
            active -= 1;
            if (isDelete) completedDeletes += 1;
            if (change.key === 'NEW_A') reject(new Error('First failure'));
            else if (change.key === 'NEW_B') reject(new Error('Second failure'));
            else resolve();
          });
        }),
      2
    );

    await settle();
    expect(started).toEqual(['DELETE_A', 'DELETE_B']);
    expect(maxActive).toBe(2);

    pending.get('DELETE_A')?.();
    await settle();
    expect(started).toEqual(['DELETE_A', 'DELETE_B']);

    pending.get('DELETE_B')?.();
    await settle();
    expect(started).toEqual(['DELETE_A', 'DELETE_B', 'NEW_A', 'NEW_B']);
    expect(upsertStartedBeforeDeletesFinished).toBe(false);

    pending.get('NEW_B')?.();
    await settle();
    pending.get('NEW_A')?.();
    await settle();
    expect(started).toEqual(['DELETE_A', 'DELETE_B', 'NEW_A', 'NEW_B', 'NEW_C']);
    pending.get('NEW_C')?.();

    expect(await failuresPromise).toEqual([
      { key: 'NEW_A', message: 'First failure' },
      { key: 'NEW_B', message: 'Second failure' },
    ]);
    expect(maxActive).toBe(2);
  });
  it('applies changes concurrently by default within a bounded limit', async () => {
    const locations: ['header'] = ['header'];
    const changes: NetworkSecretChange[] = Array.from({ length: 10 }, (_, index) => ({
      key: `KEY_${index}`,
      allowedHosts: ['example.com'],
      locations,
      value: `synthetic-${index}`,
    }));
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let active = 0;
    let maxActive = 0;

    const promise = saveNetworkSecretChanges(changes, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
    });
    await settle();
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThan(changes.length);
    release();

    expect(await promise).toEqual([]);
    expect(active).toBe(0);
  });
  it('reports clear validation errors for the first invalid field in form order', () => {
    expect(validateNetworkSecretForm(emptyNetworkSecretForm)).toEqual({
      ok: false,
      message: 'Variable name is required.',
    });
    expect(validateNetworkSecretForm({ ...emptyNetworkSecretForm, key: 'NPM_TOKEN' })).toEqual({
      ok: false,
      message: 'Value is required.',
    });
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, key: 'NPM_TOKEN', secret: 'secret' })
    ).toEqual({
      ok: false,
      message: 'Enter at least one allowed domain.',
    });
  });
  it('replaces generic schema constraints with field-specific guidance', () => {
    const valid = { key: 'NPM_TOKEN', secret: 'secret', domains: 'example.com' };
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, ...valid, key: 'bad-name' })
    ).toEqual({
      ok: false,
      message: 'Use letters, numbers, and underscores, starting with a letter or underscore.',
    });
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, ...valid, key: `A${'A'.repeat(128)}` })
    ).toEqual({
      ok: false,
      message: 'Variable name must be 128 characters or fewer.',
    });
    expect(
      validateNetworkSecretForm({ ...emptyNetworkSecretForm, ...valid, secret: 'x'.repeat(8193) })
    ).toEqual({
      ok: false,
      message: 'Value must be 8192 characters or fewer.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        ...valid,
        domains: Array.from({ length: 11 }, (_, index) => `host${index}.example.com`).join(','),
      })
    ).toEqual({
      ok: false,
      message: 'Enter at most 10 allowed domains.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        ...valid,
        domains: 'https://example.com',
      })
    ).toEqual({
      ok: false,
      message: 'Enter a valid domain name, such as example.com.',
    });
  });
  it('keeps domain-specific refusal messages and normalizes valid input', () => {
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'GH_TOKEN',
        secret: 'x',
        domains: 'example.com',
      })
    ).toEqual({
      ok: false,
      message: 'This variable belongs to managed SCM. Use another name, such as NPM_TOKEN.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'NPM_TOKEN',
        secret: 'a\nb',
        domains: 'example.com',
      })
    ).toEqual({
      ok: false,
      message: 'A network secret cannot contain a newline or NUL.',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'NPM_TOKEN',
        secret: 'x',
        domains: 'github.com',
      })
    ).toEqual({
      ok: false,
      message: 'Network secrets require a public domain outside Kilo and managed SCM hosts',
    });
    expect(
      validateNetworkSecretForm({
        ...emptyNetworkSecretForm,
        key: 'NPM_TOKEN',
        secret: 'secret',
        domains: 'EXAMPLE.COM, api.example.com, example.com',
      })
    ).toEqual({
      ok: true,
      data: {
        key: 'NPM_TOKEN',
        value: 'secret',
        allowedHosts: ['api.example.com', 'example.com'],
        locations: ['header'],
      },
    });
  });
});

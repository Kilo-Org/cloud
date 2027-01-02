import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';

import { describe, expect, it } from 'vitest';

import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';

import { createFakeCredentialBroker } from './helpers/fake-credentials.js';

import { waitFor } from './wait-for.js';
import { setTimers } from './helpers/sandbox-seams.js';
import { SANDBOX_ID, USER_ID, WORKSPACE_ID } from './sandbox-v1-workspace.helpers.js';

import {
  changeGrant,
  dueForRenewal,
  readGrant,
  readySandbox,
} from './helpers/sandbox-v1-workspace-fencing-scm-test-helpers.js';
describe('sandbox v1 workspace SCM admission', () => {
  describe('renewal', () => {
    it('renews a grant that is due with a new capability and keeps the alias', async () => {
      const { stub, alias, admit, admitted } = await readySandbox('kilo-managed');
      const before = await readGrant(stub);
      if (before === null) throw new Error('Expected a workspace grant');
      await changeGrant(stub, dueForRenewal);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const after = await readGrant(stub);
      expect(after).toMatchObject({ allocationId: before.allocationId, scm: { alias } });
      expect(after?.scm.capability?.credential).toMatch(/^kgh2\./);
      expect(after?.scm.capability?.credential).not.toBe(before.scm.capability?.credential);
      expect(after?.expiresAt).toBeGreaterThan(Date.now() + 60 * 60_000);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('revokes the grant when the broker refuses its renewal', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias, admit, admitted, refused } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : { success: false, reason: 'repository_not_installed' },
        },
      });
      await expect(admit(alias)).resolves.toEqual(admitted);
      await changeGrant(stub, dueForRenewal);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(issued).toBe(2);
      await expect(readGrant(stub)).resolves.toBeNull();
      await expect(admit(alias)).resolves.toEqual(refused);
    });

    it('refuses an admission whose capability refresh the broker never answers, in bound', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias, admit, refused } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : new Promise(() => {}),
        },
      });
      await runInDurableObject(stub, async instance => {
        setTimers(instance, { grantIssueMs: 500 });
      });
      // The cached capability expired, so admission asks the broker again.
      await changeGrant(stub, grant => ({
        ...grant,
        scm: {
          ...grant.scm,
          capability: grant.scm.capability && {
            ...grant.scm.capability,
            issuedAt: Date.now() - 2_000,
            expiresAt: Date.now() - 1_000,
          },
        },
      }));
      const stalled = new Promise(resolve => setTimeout(() => resolve('stalled'), 5_000));
      await expect(Promise.race([admit(alias), stalled])).resolves.toEqual(refused);
      expect(issued).toBe(2);
      // The lifecycle queue is free again: a stop goes through.
      await expect(Promise.race([stub.stopWorkspaceSandbox(), stalled])).resolves.toMatchObject({
        stopRequested: true,
      });
    });
  });

  type Sandbox = Awaited<ReturnType<typeof readySandbox>>;
  const refusals: Array<[string, (sandbox: Sandbox) => Promise<unknown>]> = [
    [
      'an alias the grant does not hold',
      ({ admit }) => admit(createControlPlaneCredential(SANDBOX_ID, 'github')),
    ],
    [
      'an alias for another sandbox',
      ({ admit }) => admit(createControlPlaneCredential('sbx_other_sandbox', 'github')),
    ],
    ['the alias presented from another machine', ({ admit, alias }) => admit(alias, true)],
    [
      'a grant for another user',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, userId: 'user-2' }));
        return admit(alias);
      },
    ],
    [
      'a grant for another organization',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({
          ...grant,
          orgId: '99999999-9999-4999-8999-999999999999',
        }));
        return admit(alias);
      },
    ],
    [
      'an expired grant',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, expiresAt: Date.now() - 1 }));
        return admit(alias);
      },
    ],
    [
      'a grant issued to a replaced allocation',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, allocationId: crypto.randomUUID() }));
        return admit(alias);
      },
    ],
    [
      'the alias after a stop',
      async ({ stub, admit, alias }) => {
        await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
        return admit(alias);
      },
    ],
    [
      'the alias after a delete',
      async ({ stub, admit, alias }) => {
        await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
        return admit(alias);
      },
    ],
  ];

  describe.each(['kilo-managed', 'aws-ec2'] as const)('on %s', kind => {
    it('admits the workspace alias with no chat, twice', async () => {
      const { admit, alias, admitted } = await readySandbox(kind);
      await expect(admit(alias)).resolves.toEqual(admitted);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('admits the clone the wrapper runs before it answers the preparation', async () => {
      let checked = false;
      await readySandbox(kind, {}, async ({ status, admit, alias, admitted }) => {
        expect(await status()).toBe('preparing');
        await expect(admit(alias)).resolves.toEqual(admitted);
        checked = true;
      });
      expect(checked).toBe(true);
    });

    it.each(refusals)('refuses %s', async (_case, attempt) => {
      const sandbox = await readySandbox(kind);
      await expect(sandbox.admit(sandbox.alias)).resolves.toEqual(sandbox.admitted);
      await expect(attempt(sandbox)).resolves.toEqual(sandbox.refused);
    });
  });
});

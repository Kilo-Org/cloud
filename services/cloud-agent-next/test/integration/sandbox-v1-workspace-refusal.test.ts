import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { markWorkspaceDeleted } from '../../src/control-plane/sandbox/workspace-spec.js';
import { ProviderCreationError } from '../../src/sandbox-control/provider.js';
import { workspaceSpec as workspaceSpecTable } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import type { SandboxPrepareCredentials } from '../../src/shared/control-plane-protocol.js';
import { defaultTimers, holdQueue, sandboxDb, seedAllocation } from './helpers/sandbox-control.js';
import { setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';
import {
  OTHER_SESSION,
  OTHER_WORKSPACE_ID,
  type RefusalRow,
  USER_ID,
  WORKSPACE_ID,
  adoptedStub,
  answerOf,
  awsSecret,
  bumpSpecRevision,
  computeCheckRuns,
  deleteAnswer,
  denyComputeOnce,
  ec2Placement,
  expectAnswer,
  freshStub,
  preparation,
  preparationSession,
  prepareAnswer,
  prepareToReady,
  readyEc2Workspace,
  refuseQuota,
  repositoryPreparation,
  repositoryWorkspace,
  retainDisk,
  retireProviderBinding,
  runningEc2WithSecretHost,
  secretCredentials,
  seedDeleted,
  seedUnconfirmedStop,
  stopAnswer,
  stopMeanwhile,
  stoppedWorkspace,
  wakeAnswer,
  whileQueued,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 refusal order', () => {
  const prepareRows: RefusalRow[] = [
    {
      first: 'the spec schema',
      second: 'the credentials schema',
      answer: /^fault: .*specRevision/s,
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(
          stub,
          { ...preparation, specRevision: -1 },
          { sessionId: 'not-a-session' as SandboxPrepareCredentials['sessionId'] }
        );
      },
    },
    {
      first: 'the credentials schema',
      second: 'a Git token in the spec',
      answer: /^fault: .*sessionId/s,
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(
          stub,
          { ...preparation, git: { url: 'https://github.com/o/r', token: 'spec-token' } },
          { sessionId: 'not-a-session' as SandboxPrepareCredentials['sessionId'] }
        );
      },
    },
    {
      first: 'a Git token in the spec',
      second: 'a credential-bearing Git URL',
      answer: 'fault: The preparation spec must not carry a Git token',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          git: { url: 'https://user@github.com/o/r', token: 'spec-token' },
        });
      },
    },
    {
      first: 'a credential-bearing Git URL',
      second: 'disk provenance in the spec',
      answer: 'fault: The workspace Git URL must be a credential-free HTTP URL',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          git: { url: 'https://user@github.com/o/r' },
          retainedAllocationId: 'alloc-earlier',
        });
      },
    },
    {
      first: 'disk provenance in the spec',
      second: 'no workspace record',
      answer: 'fault: The preparation spec must not carry disk provenance',
      run: () =>
        prepareAnswer(freshStub(), { ...preparation, retainedAllocationId: 'alloc-earlier' }),
    },
    {
      first: 'no workspace record',
      second: 'another session',
      answer: 'fault: The workspace has no persisted spec',
      run: () => prepareAnswer(freshStub(), { ...preparation, sessionId: OTHER_SESSION }),
    },
    {
      first: 'a deleted workspace',
      second: 'another session',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub } = await adoptedStub();
        await seedDeleted(stub);
        return prepareAnswer(stub, { ...preparation, sessionId: OTHER_SESSION });
      },
    },
    {
      first: 'another session',
      second: 'another workspace',
      answer: 'fault: The preparation session does not match the workspace',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          sessionId: OTHER_SESSION,
          workspaceId: OTHER_WORKSPACE_ID,
        });
      },
    },
    {
      first: 'another workspace',
      second: 'another directory',
      answer: 'fault: The workspace spec names another workspace',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          workspaceId: OTHER_WORKSPACE_ID,
          directory: '/workspace/elsewhere',
        });
      },
    },
    {
      first: 'another directory',
      second: 'another spec revision',
      answer: 'fault: The workspace directory does not match its record',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          directory: '/workspace/elsewhere',
          specRevision: 2,
        });
      },
    },
    {
      first: 'another spec revision',
      second: 'a repository the stored preparation did not clone',
      answer: 'fault: The preparation does not match the workspace spec',
      run: async () => {
        const { stub } = await stoppedWorkspace();
        return prepareAnswer(stub, {
          ...preparation,
          specRevision: 2,
          git: { url: 'https://github.com/o/r' },
        });
      },
    },
    {
      first: 'a repository the stored preparation did not clone',
      second: 'no admitted repository',
      answer: 'fault: The preparation repository does not match the workspace spec',
      run: async () => {
        const { stub } = await stoppedWorkspace();
        return prepareAnswer(stub, { ...preparation, git: { url: 'https://github.com/o/r' } });
      },
    },
    {
      first: 'no admitted repository',
      second: 'workspace_stopping',
      answer: 'fault: The workspace has no admitted repository',
      run: async () => {
        const { stub } = await adoptedStub();
        await seedUnconfirmedStop(stub);
        return prepareAnswer(stub, { ...preparation, git: { url: 'https://github.com/o/r' } });
      },
    },
    {
      first: 'workspace_stopping',
      second: 'a placement read that throws on a retired provider binding',
      answer: 'workspace_stopping (retryable): The workspace is stopping',
      run: async () => {
        const { stub } = await adoptedStub(repositoryWorkspace);
        await seedUnconfirmedStop(stub);
        return prepareAnswer(stub, repositoryPreparation);
      },
    },
    {
      // A repository needs no caller credential: the sandbox issues its own when the wrapper binds.
      first: 'a placement read that throws on a retired provider binding',
      second: 'invalid_network_secrets',
      answer: 'fault: The workspace provider binding is retired',
      run: async () => {
        const { stub } = await adoptedStub(repositoryWorkspace);
        await runInDurableObject(stub, (_instance, state) => retireProviderBinding(state));
        return prepareAnswer(stub, repositoryPreparation, {
          sessionId: preparationSession,
          networkSecrets: awsSecret('api.example.com'),
        });
      },
    },
    {
      first: 'invalid_network_secrets',
      second: 'credentials for another session',
      answer: /^invalid_network_secrets \(final\): /,
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, preparation, {
          sessionId: OTHER_SESSION,
          networkSecrets: awsSecret('api.example.com'),
        });
      },
    },
    {
      first: 'credentials for another session',
      second: 'expired credentials',
      answer: 'fault: The preparation credential names another workspace identity',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, preparation, {
          sessionId: OTHER_SESSION,
          networkSecrets: {},
          expiresAt: Date.now() - 1_000,
        });
      },
    },
    {
      first: 'expired credentials',
      second: 'the queued workspace_stopping of a Stop in flight',
      answer: 'credential_expired (retryable): The preparation credential has expired',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        return runInDurableObject(stub, async instance => {
          const release = await holdQueue(instance, provider.adapter);
          try {
            void instance.stopWorkspaceSandbox();
            return await answerOf(
              instance.prepareV1WorkspaceSandbox({
                spec: preparation,
                credentials: {
                  sessionId: preparationSession,
                  networkSecrets: {},
                  expiresAt: Date.now() - 1_000,
                },
              })
            );
          } finally {
            await release();
          }
        });
      },
    },
    {
      first: 'the queued check for a deleted workspace',
      second: 'the queued workspace_stopping',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        return whileQueued(
          stub,
          provider,
          instance => answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation })),
          async (instance, state) => {
            markWorkspaceDeleted(sandboxDb(state));
            const current = await instance.getAllocationState();
            seedAllocation(state, { ...current, unconfirmedProviderRef: 'mem_unconfirmed' });
          }
        );
      },
    },
    {
      first: 'the queued workspace_stopping of a Stop in flight',
      second: 'prepare_superseded',
      answer: 'workspace_stopping (retryable): The workspace is stopping',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        let stopped: Promise<unknown> | undefined;
        const answer = await whileQueued(
          stub,
          provider,
          instance => answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation })),
          (instance, state) => {
            bumpSpecRevision(state);
            stopped = instance.stopWorkspaceSandbox();
          }
        );
        await stopped;
        return answer;
      },
    },
    {
      first: 'prepare_superseded',
      second: 'the queued credential_expired of a grant that ends at once',
      answer: 'prepare_superseded (retryable): The preparation was superseded',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        await runInDurableObject(stub, instance => setTimers(instance, { credentialGrantMs: 0 }));
        return whileQueued(
          stub,
          provider,
          instance =>
            answerOf(
              instance.prepareV1WorkspaceSandbox({
                spec: preparation,
                credentials: secretCredentials,
              })
            ),
          (_instance, state) => bumpSpecRevision(state)
        );
      },
    },
    {
      first: 'the queued credential_expired of a grant that ends at once',
      second: 'compute_not_entitled',
      answer: 'credential_expired (retryable): The preparation credential has expired',
      run: async () => {
        const { stub } = await stoppedWorkspace();
        await runInDurableObject(stub, instance => setTimers(instance, { credentialGrantMs: 0 }));
        await denyComputeOnce(stub);
        return prepareAnswer(stub, preparation, secretCredentials);
      },
    },
    {
      first: 'the queued credential_expired of a grant that ends at once',
      second: 'restart_required',
      answer: 'credential_expired (retryable): The preparation credential has expired',
      run: async () => {
        const { stub, wrapper } = await runningEc2WithSecretHost();
        await runInDurableObject(stub, instance => setTimers(instance, { credentialGrantMs: 0 }));
        const answer = await prepareAnswer(stub, preparation, {
          sessionId: preparationSession,
          networkSecrets: awsSecret('other.example.com'),
        });
        wrapper.close();
        return answer;
      },
    },
    {
      // The second prepare_superseded (no journal row to begin) follows, but the same queued
      // task already refused a missing or deleted workspace, so nothing reaches it.
      first: 'restart_required',
      second: 'nothing later on a running allocation',
      answer: 'restart_required (final): The new network secret hosts require a workspace restart',
      run: async () => {
        const { stub, wrapper } = await runningEc2WithSecretHost();
        const answer = await prepareAnswer(stub, preparation, {
          sessionId: preparationSession,
          networkSecrets: awsSecret('other.example.com'),
        });
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'compute_not_entitled',
      second: 'ensureAllocation’s check for a deleted workspace',
      answer: 'compute_not_entitled (final): The workspace is not entitled to sandbox compute',
      run: async () => {
        const { stub } = await adoptedStub();
        await denyComputeOnce(stub, (_instance, state) => markWorkspaceDeleted(sandboxDb(state)));
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'ensureAllocation’s check for a deleted workspace',
      second: 'no active preparation',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub } = await adoptedStub();
        await computeCheckRuns(stub, (_instance, state) => {
          markWorkspaceDeleted(sandboxDb(state));
          return { ok: true };
        });
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'no active preparation',
      second: 'a Stop in flight',
      // Today: a fault (bug: a Stop that commits while the compute check is out turns a
      // create into a 500 instead of workspace_stopping).
      answer: 'fault: The workspace has no active preparation',
      run: async () => {
        const { stub } = await adoptedStub();
        await computeCheckRuns(stub, async (instance, state) => {
          sandboxDb(state).update(workspaceSpecTable).set({ desired_state: 'stopped' }).run();
          await stopMeanwhile(instance);
          return { ok: true };
        });
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'a Stop in flight',
      second: 'quota_exceeded',
      // Today: a fault (bug: a Stop that arrives while the compute check is out turns a
      // create into a 500 instead of workspace_stopping).
      answer: 'fault: The workspace is stopping',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        await computeCheckRuns(stub, async instance => {
          await stopMeanwhile(instance);
          return { ok: true };
        });
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'compute_not_entitled',
      second: 'quota_exceeded',
      answer: 'compute_not_entitled (final): The workspace is not entitled to sandbox compute',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        await denyComputeOnce(stub);
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'compute_admission_unavailable for an entitlement check that may pass later',
      second: 'quota_exceeded',
      answer: 'compute_admission_unavailable (retryable): Compute admission is unavailable',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        await computeCheckRuns(stub, () => ({
          ok: false,
          reason: 'entitlement_check_unavailable',
          retryable: true,
        }));
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'quota_exceeded',
      second: 'nothing',
      answer: 'quota_exceeded (final): The account holds the maximum active containers',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'compute_admission_unavailable for a billing admission that failed',
      second: 'nothing',
      answer: 'compute_admission_unavailable (retryable): Compute admission is unavailable',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        provider.adapter.admitStart = async () => {
          throw new Error('Billing is unavailable');
        };
        return prepareAnswer(stub, preparation);
      },
    },
  ];

  it.each(prepareRows)('prepare: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });

  const wakeRows: RefusalRow[] = [
    {
      first: 'a deleted workspace',
      second: 'disk_recovery_pending for an unconfirmed stop',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        retainDisk(provider);
        await seedUnconfirmedStop(stub);
        await seedDeleted(stub);
        return wakeAnswer(stub);
      },
    },
    {
      first: 'disk_recovery_pending for an unconfirmed stop',
      second: 'not_ready',
      answer:
        'disk_recovery_pending (retryable): The current workspace disk needs a confirmed stop or wrapper reconnect',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        retainDisk(provider);
        await seedUnconfirmedStop(stub);
        return wakeAnswer(stub);
      },
    },
    {
      first: 'not_ready',
      second: 'the retained-disk probe answering stopping',
      answer: 'not_ready (retryable): The workspace needs a valid preparation before wake',
      run: async () => {
        const { stub, provider } = await adoptedStub({
          ...ec2Placement,
          profileId: '22222222-2222-4222-8222-222222222222',
        });
        const disk = retainDisk(provider);
        disk.available = async () => {
          throw new ProviderCreationError('stopping');
        };
        const answer = await wakeAnswer(stub);
        expect(disk.availableCalls).toBe(0);
        return answer;
      },
    },
    // The probe answering stopping before layers_required is pinned by 'answers a stopping
    // retained-disk check as retryable for a layered fresh-disk wake'.
    {
      first: 'layers_required',
      second: 'the refusals of the preparation it starts',
      answer:
        'layers_required (retryable): The workspace needs its environment and profile layers to prepare a fresh disk',
      run: async () => {
        const { stub } = await stoppedWorkspace(
          { ...repositoryWorkspace, profileId: '22222222-2222-4222-8222-222222222222' },
          repositoryPreparation
        );
        return wakeAnswer(stub);
      },
    },
    {
      first: 'the coded refusals of the preparation it starts',
      second: 'nothing',
      answer: 'workspace_stopping (retryable): The workspace is stopping',
      run: async () => {
        // Ephemeral compute skips wake's own disk check, so the preparation refuses.
        const { stub } = await stoppedWorkspace();
        await seedUnconfirmedStop(stub);
        return wakeAnswer(stub);
      },
    },
  ];

  it.each(wakeRows)('wake: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });

  // A live process or an unfinished request or upload names itself; every other gate refusal
  // still reads capture_failed with the same message, including the ones a retry cannot fix (bug:
  // the client cannot tell them apart).
  const captureFailed =
    'capture_failed (retryable): There is no verified recoverable disk for the current allocation';

  const stopRows: RefusalRow[] = [
    {
      first: 'not_found',
      second: 'the gate’s refusal of a missing workspace',
      answer: 'not_found (final): The workspace does not exist',
      run: () => stopAnswer(freshStub()),
    },
    {
      first: 'workspace_deleted',
      second: 'the gate’s refusal of a deleted workspace',
      answer: 'workspace_deleted (final): The workspace is deleted',
      run: async () => {
        const { stub } = await adoptedStub();
        await seedDeleted(stub);
        return stopAnswer(stub);
      },
    },
    {
      first: 'an unconfirmed stop the provider cannot resume',
      second: 'the gate’s already-stopped answer',
      answer: captureFailed,
      run: async () => {
        const { stub } = await adoptedStub();
        await seedUnconfirmedStop(stub);
        return stopAnswer(stub);
      },
    },
    {
      first: 'already stopped',
      second: 'the verified disk durable compute needs',
      answer: 'ok',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        const disk = retainDisk(provider);
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        return answer;
      },
    },
    {
      first: 'already stopping',
      second: 'the verified disk durable compute needs',
      answer: 'ok',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        const providerStop = Promise.withResolvers<'terminal'>();
        disk.stopVerified = () => providerStop.promise;
        await expect(stopAnswer(stub)).resolves.toBe('ok');
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopping'));
        const verified = disk.verifyCalls;
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(verified);
        providerStop.resolve('terminal');
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'ephemeral compute',
      second: 'a live process',
      answer: 'ok',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        const { wrapper } = await prepareToReady(stub, provider);
        wrapper.heartbeat(false, false, [{ processId: 'p-live', status: 'running' }]);
        await waitFor(async () =>
          expect(await stub.getWorkspaceProcesses()).toContainEqual(
            expect.objectContaining({ pid: 'p-live', status: 'running' })
          )
        );
        const answer = await stopAnswer(stub);
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'a creating allocation with no provider ref',
      second: 'the verified disk durable compute needs',
      answer: 'ok',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        const disk = retainDisk(provider);
        const create = provider.adapter.create.bind(provider.adapter);
        const created = Promise.withResolvers<void>();
        let createCalled = false;
        provider.adapter.create = async intent => {
          createCalled = true;
          await created.promise;
          return create(intent);
        };
        // One callback holds the create and answers it, so its promises stay in one context.
        const answer = await runInDurableObject(stub, async instance => {
          const prepared = instance.prepareWorkspaceSandbox({ spec: preparation });
          await waitFor(() => expect(createCalled).toBe(true));
          expect(await instance.getAllocationState()).toMatchObject({
            kind: 'creating',
            providerRef: null,
          });
          const stopped = await answerOf(instance.stopWorkspaceSandbox());
          created.resolve();
          await prepared;
          return stopped;
        });
        expect(disk.verifyCalls).toBe(0);
        return answer;
      },
    },
    {
      first: 'a starting allocation with a provider ref',
      second: 'nothing: durable compute needs a verified disk',
      answer: captureFailed,
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        retainDisk(provider);
        await runInDurableObject(stub, instance =>
          instance.prepareWorkspaceSandbox({ spec: preparation })
        );
        await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
        const state = await stub.getAllocationState();
        expect(state.kind).toBe('starting');
        expect(state.providerRef).not.toBeNull();
        return stopAnswer(stub);
      },
    },
    {
      first: 'a disconnected allocation past its reconnect window',
      second: 'the refusal of an allocation with no wrapper',
      answer: 'ok',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        wrapper.close();
        await waitFor(async () =>
          expect((await stub.getAllocationState()).kind).toBe('disconnected')
        );
        await runInDurableObject(stub, async (instance, state) => {
          const current = await instance.getAllocationState();
          seedAllocation(state, {
            ...current,
            lastFrameAt: Date.now() - defaultTimers().reconnectMs,
          });
        });
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(1);
        return answer;
      },
    },
    {
      first: 'a disconnected allocation in its reconnect window',
      second: 'nothing: durable compute needs a verified disk',
      answer: captureFailed,
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        wrapper.close();
        await waitFor(async () =>
          expect((await stub.getAllocationState()).kind).toBe('disconnected')
        );
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        return answer;
      },
    },
    {
      first: 'a live process',
      second: 'the disk capture',
      answer:
        'processes_running (retryable): A process is still running in the sandbox; kill it or let it exit, then stop again',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        wrapper.heartbeat(false, false, [{ processId: 'p-live', status: 'running' }]);
        await waitFor(async () =>
          expect(await stub.getWorkspaceProcesses()).toContainEqual(
            expect.objectContaining({ pid: 'p-live', status: 'running' })
          )
        );
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'a request still in flight',
      second: 'the disk capture',
      answer:
        'sandbox_busy (retryable): A request or upload is still in progress; stop again once it finishes',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        const read = stub.readWorkspaceFile('notes.txt');
        const op = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
        if (op?.type !== 'sandbox.file.op') throw new Error('expected file op');
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        wrapper.send({
          type: 'sandbox.result',
          requestId: op.requestId,
          ok: false,
          error: { code: 'not_found', message: 'The path does not exist', retryable: false },
        });
        await read;
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'the disk capture of an idle connected allocation',
      second: 'nothing',
      answer: 'ok',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(1);
        wrapper.close();
        return answer;
      },
    },
  ];

  it.each(stopRows)('stop: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });

  it('stop: a stop in flight answers an explicit Stop before its own gate does', async () => {
    const { stub, wrapper, disk } = await readyEc2Workspace();
    const { allocationId } = await stub.getAllocationState();
    const processId = 'p-live';
    wrapper.heartbeat(false, false, [{ processId, status: 'running' }]);
    await waitFor(async () =>
      expect(await stub.getWorkspaceProcesses()).toContainEqual(
        expect.objectContaining({ pid: processId, status: 'running' })
      )
    );
    // A denied entitlement starts a lease stop, which waits for the live process to end.
    await runInDurableObject(stub, (instance, state) => {
      state.storage.kv.put('workspace_provider_lease', {
        allocationId,
        expiresAt: Date.now() + DEADLINE_MS.idleStopLeaseMargin + 10_000,
      });
      state.storage.kv.put('workspace_compute_admission_check', Date.now());
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'managed_compute_not_paid',
      }));
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    let settled = false;
    const explicit = stopAnswer(stub).then(answer => {
      settled = true;
      return answer;
    });
    await new Promise(resolve => setTimeout(resolve, 500));
    // Alone, this Stop would answer processes_running for the live process; here it waits
    // for the lease stop and takes its answer, whatever its own arguments.
    expect(settled).toBe(false);
    expect(disk.verifyCalls).toBe(0);
    wrapper.send({ type: 'sandbox.process.exit', processId, signal: 'SIGKILL' });
    wrapper.heartbeat(false, false, []);
    await expect(explicit).resolves.toBe('ok');
    expect(disk.verifyCalls).toBe(1);
    wrapper.close();
  });

  const deleteRows: RefusalRow[] = [
    {
      first: 'no workspace record',
      second: 'another workspace',
      answer: 'fault: The sandbox has no workspace record',
      run: () => deleteAnswer(freshStub(), OTHER_WORKSPACE_ID, USER_ID),
    },
    {
      first: 'another workspace',
      second: 'another owner',
      answer: 'fault: The stored workspace does not match the deleted workspace',
      run: async () => {
        const { stub } = await adoptedStub();
        return deleteAnswer(stub, OTHER_WORKSPACE_ID, 'user-other');
      },
    },
    // Another owner before the tombstone is pinned by 'rejects a delete from another owner
    // before disabling the workspace', which also pins the idempotent repeat.
    {
      first: 'another owner',
      second: 'the idempotent repeat of a delete',
      answer: 'fault: Sandbox owner mismatch',
      run: async () => {
        const { stub } = await adoptedStub();
        await expect(deleteAnswer(stub, WORKSPACE_ID, USER_ID)).resolves.toBe('ok');
        return deleteAnswer(stub, WORKSPACE_ID, 'user-other');
      },
    },
  ];

  it.each(deleteRows)('delete: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });
});

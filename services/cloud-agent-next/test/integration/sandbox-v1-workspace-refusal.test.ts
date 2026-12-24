import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import {
  markWorkspaceDeleted,
  readWorkspaceSpec,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import {
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { writeRoute, type RouteRecord } from '../../src/control-plane/sandbox/routes.js';
import {
  reconcileRetainedWorkspaceRelease,
  retainedWorkspaceReleaseBlockerFor,
  scheduleRetainedWorkspaceRelease,
} from '../../src/control-plane/sandbox/workspace-teardown.js';
import { workspaceDiskCanRestore } from '../../src/control-plane/sandbox/workspace-prepare.js';
import { DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS } from '../../src/control-plane/sandbox/retained-workspace-release.js';
import {
  ProviderCreationError,
  type ProviderCreateIntent,
} from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
  workspaceSpec as workspaceSpecTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import type { SandboxPrepareCredentials } from '../../src/shared/control-plane-protocol.js';
import {
  alarmAt,
  defaultTimers,
  holdQueue,
  sandboxDb,
  seedAllocation,
} from './helpers/sandbox-control.js';
import { setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';
import {
  DIRECTORY,
  OTHER_SESSION,
  OTHER_WORKSPACE_ID,
  type RefusalRow,
  SANDBOX_ID,
  type SandboxControlStub,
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
  fakeProvider,
  freshStub,
  installTestDoubles,
  preparation,
  preparationSession,
  prepareAnswer,
  prepareSpec,
  prepareToReady,
  readyEc2Workspace,
  refuseQuota,
  repositoryPreparation,
  repositoryWorkspace,
  retainDisk,
  retireProviderBinding,
  runningEc2WithSecretHost,
  sandboxNamespace,
  secretCredentials,
  seedDeleted,
  seedUnconfirmedStop,
  spec,
  stopAnswer,
  stopMeanwhile,
  stoppedWorkspace,
  trackWrapper,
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

describe('retained workspace release', () => {
  const GENERATION = '11111111-2222-4333-8444-555555555555';
  const RETAINED_ALLOCATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const SESSION = 'workspace_22222222-3333-4444-8555-666666666666';
  const KILO_SESSION = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';

  /** The route a one-off or interactive session leaves behind. */
  function chatRoute(origin: string, state: RouteRecord['state'] = 'ready'): RouteRecord {
    return {
      sessionId: SESSION,
      spec: {
        sessionId: SESSION,
        kiloSessionId: KILO_SESSION,
        directory: DIRECTORY,
        attemptId: 'attempt-1',
      },
      grant: null,
      credentialSource: {
        userId: USER_ID,
        kiloSessionId: KILO_SESSION,
        runtimeCredentialKind: 'uts-inference',
        createdOnPlatform: origin,
        scopeId: WORKSPACE_ID,
        workspaceId: WORKSPACE_ID,
      },
      environment: null,
      state,
      attemptId: 'attempt-1',
      attemptDeadlineAt: Date.now() + 3_600_000,
      reason: null,
    };
  }

  /** A provider whose stopped workspace keeps one root disk this test controls. */
  async function adoptedRetained(
    graceMs: number,
    options: {
      contract?: 'sandbox_v1' | 'legacy_chat_workspace';
      destroyResults?: Array<'destroyed' | 'retryable'>;
      interactiveGraceMs?: number;
    } = {}
  ) {
    const provider = fakeProvider();
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await installTestDoubles(stub, provider, {
      BYOC_RETAINED_DISK_IDLE_MS: String(graceMs),
      BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS: String(
        options.interactiveGraceMs ?? DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS
      ),
    });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: options.contract ?? 'legacy_chat_workspace',
      origin: 'cloud-agent-web',
      spec: spec(),
    });
    const destroyed: string[] = [];
    const createCalls: ProviderCreateIntent[] = [];
    const create = provider.adapter.create.bind(provider.adapter);
    provider.adapter.create = async intent => {
      createCalls.push(intent);
      return create(intent);
    };
    const destroyCalls: Array<{ generation: string; allocationId?: string }> = [];
    const results = [...(options.destroyResults ?? [])];
    const availableCalls: number[] = [];
    // The provider's view of the disk. A newer allocation can take the same
    // generation, so the tests change `allocationId` while the DO still reports
    // `stopped`. `phase` mirrors the EC2 workspace lifecycle.
    const retained = {
      generation: GENERATION,
      allocationId: RETAINED_ALLOCATION,
      phase: 'retained' as 'retained' | 'reserved' | 'destroying',
    };
    Object.assign(provider.adapter, {
      retainedWorkspace: {
        diskSizeGiB: 32,
        available: async () => {
          availableCalls.push(Date.now());
          return retained.phase === 'retained';
        },
        verifyCurrentDisk: async () => true,
        stopVerified: async () => 'terminal' as const,
        target: async () => ({
          generation: retained.generation,
          allocationId: retained.allocationId,
          retained: retained.phase === 'retained',
        }),
        destroy: async (disk: { generation: string; allocationId?: string }) => {
          // Record every call, including a refused fence, so a Sandbox DO claim
          // regression fails here and not only in the lifecycle unit tests.
          destroyCalls.push(disk);
          if (disk.generation !== retained.generation) return 'refused' as const;
          if (disk.allocationId !== undefined) {
            if (retained.phase !== 'retained' && retained.phase !== 'destroying')
              return 'refused' as const;
            if (disk.allocationId !== retained.allocationId) return 'refused' as const;
          }
          retained.phase = 'destroying';
          destroyed.push(disk.generation);
          return results.shift() ?? ('destroyed' as const);
        },
      },
    });
    return { stub, provider, destroyed, createCalls, destroyCalls, retained, availableCalls };
  }

  /** Prepares the workspace, disconnects, then stops the allocation. */
  async function prepareAndStop(
    stub: SandboxControlStub,
    provider: ReturnType<typeof fakeProvider>,
    origin?: string
  ) {
    const { wrapper } = await prepareToReady(stub, provider);
    if (origin !== undefined) {
      await runInDurableObject(stub, instance => {
        writeRoute(instance['db'], chatRoute(origin));
      });
    }
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
  }

  async function moveReleaseDue(stub: SandboxControlStub) {
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({
        ...record,
        retryAt: Date.now() - 1,
        dueAt: Date.now() - 1,
      });
    });
  }

  const release = (stub: SandboxControlStub) =>
    runInDurableObject(stub, instance => instance['owners'].teardown.release());

  it('releases the retained disk after the grace period and never before it', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(3_600_000);
    expect(scheduled.retryAt).toBe(scheduled.dueAt);
    expect(scheduled.startedAt).toBeUndefined();

    // The release obligation owns its deadline: run the earlier alarm and
    // assert it re-arms for the release, rather than any earlier timer.
    const armed = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(armed).not.toBeNull();
    if (armed! < scheduled.dueAt) {
      await alarmAt(stub, armed!);
      expect(
        await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
      ).toBe(scheduled.dueAt);
    } else {
      expect(armed).toBe(scheduled.dueAt);
    }

    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeDefined();

    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
    expect(await stub.getAllocationState()).toMatchObject({ kind: 'stopped' });
  });

  it('uses the interactive grace after the stop retired an interactive route', async () => {
    const interactiveGraceMs = 1_209_600_000;
    const { stub, provider, destroyed } = await adoptedRetained(600_000, { interactiveGraceMs });
    const { wrapper } = await prepareToReady(stub, provider);
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
    });
    // The stop path retires the route before the release is scheduled. The
    // workspace's persisted classification must survive that retirement.
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    await runInDurableObject(stub, instance => {
      expect(instance['db'].select().from(routesTable).all()).toEqual([]);
    });
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveGraceMs);
    expect(destroyed).toEqual([]);
  });

  /** The web chat registration a one-off interactive chat sends. */
  function webRegistration(sessionId: string, createdAt = 1) {
    return buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
        auth: { kiloSessionId: KILO_SESSION, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: createdAt },
      },
      { provider: 'cloudflare-containers' }
    );
  }

  /** Starts one chat preparation and waits for its wrapper to report ready. */
  async function chatReady(
    stub: SandboxControlStub,
    provider: ReturnType<typeof fakeProvider>,
    input: ReturnType<typeof webRegistration>
  ) {
    const prepared = await stub.prepare(input);
    expect(prepared).toMatchObject({ state: 'preparing' });
    await waitFor(() => expect(provider.launchEnvs.length).toBeGreaterThan(0));
    const launch = provider.launchEnvs.at(-1)!;
    const credential = launch.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launch.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');
    const wrapper = trackWrapper(await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential }));
    const hello = await wrapper.hello({
      wrapperId: `wr_${allocationId.slice(0, 8)}`,
      allocationId,
    });
    if (hello?.type !== 'welcome') throw new Error('hello refused');
    let frame = await wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.credentials',
    ]);
    while (frame !== null && frame.type !== 'session.prepare') {
      frame = await wrapper.nextSkipping([
        'heartbeat_ack',
        'sandbox.process.credit',
        'session.credentials',
      ]);
    }
    if (frame?.type !== 'session.prepare')
      throw new Error(
        `expected session.prepare, got ${JSON.stringify(await stub.status({ sessionId: input.spec.sessionId }))}`
      );
    wrapper.send({ type: 'session.ready', sessionId: input.spec.sessionId });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: input.spec.sessionId })).view.state).toBe('ready')
    );
    return { wrapper, allocationId };
  }

  /** Schedules one interactive release and leaves it due for the first attempt. */
  async function scheduledInteractiveRelease(
    unattendedMs = 600_000,
    interactiveMs = 1_209_600_000
  ) {
    const setup = await adoptedRetained(unattendedMs, { interactiveGraceMs: interactiveMs });
    await runInDurableObject(setup.stub, instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId: KILO_SESSION,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const input = webRegistration(SESSION);
    const { wrapper } = await chatReady(setup.stub, setup.provider, input);
    // The release retires the chat route; the workspace keeps the interactive mark.
    await expect(setup.stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    wrapper.close();
    await waitFor(async () =>
      expect((await setup.stub.getAllocationState()).kind).toBe('disconnected')
    );
    await runInDurableObject(setup.stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await setup.stub.getAllocationState()).kind).toBe('stopped'));
    expect(await release(setup.stub)).toMatchObject({ graceKind: 'interactive' });
    await moveReleaseDue(setup.stub);
    return setup;
  }

  it('classifies a pre-existing interactive route before an automatic stop retires it', async () => {
    const unattendedMs = 600_000;
    const interactiveMs = 1_209_600_000;
    const { stub, provider, destroyed } = await adoptedRetained(unattendedMs, {
      interactiveGraceMs: interactiveMs,
    });
    const { wrapper } = await prepareToReady(stub, provider);
    // A route that existed before this deploy: written directly, so no mark.
    await runInDurableObject(stub, async instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
      expect(instance['owners'].teardown.interactive()).toBe(false);
    });
    // The normal idle/disconnect stop retires the route without a release call.
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(true);
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveMs);

    // Past the unattended deadline the interactive disk is still retained.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(scheduled.scheduledAt + unattendedMs + 1);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([]);
      expect(await release(stub)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records one reset notice after a confirmed interactive release only', async () => {
    const interactiveMs = 1_209_600_000;
    const { stub, destroyed } = await scheduledInteractiveRelease(600_000, interactiveMs);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toEqual({ graceMs: interactiveMs });
    expect(await release(stub)).toBeUndefined();
  });

  it('records no reset notice for an unattended release', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();
  });

  it('records no reset notice when the provider refuses the teardown', async () => {
    const { stub, retained, destroyed } = await scheduledInteractiveRelease();
    // A newer provider allocation reserved the disk after the release started.
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({
        ...record,
        retryAt: Date.now() - 1,
        startedAt: Date.now(),
      });
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();
  });

  it('completes the first send on a fresh VM and reports the reset once', async () => {
    const interactiveMs = 1_209_600_000;
    const { stub, provider } = await scheduledInteractiveRelease(600_000, interactiveMs);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );

    const notices: Array<{ sessionId: string; attemptId: string; detail: string }> = [];
    await runInDurableObject(stub, instance => {
      Reflect.set(
        instance['owners'].sessions,
        'recordWorkspaceReset',
        async (sessionId: string, attemptId: string, detail: string) => {
          notices.push({ sessionId, attemptId, detail });
          return true;
        }
      );
    });

    const input = webRegistration(SESSION);
    // The first interactive resume after the release starts a fresh VM.
    const launches = provider.launchEnvs.length;
    const prepared = await stub.prepare(input);
    expect(prepared).toMatchObject({ state: 'preparing' });
    const attemptId = prepared.state === 'preparing' ? prepared.attemptId : undefined;
    expect(notices).toContainEqual({
      sessionId: SESSION,
      attemptId,
      detail:
        'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.',
    });
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();

    const resumed = await chatReady(stub, provider, input);
    expect(provider.launchEnvs).toHaveLength(launches + 1);
    expect(resumed.allocationId).not.toBe(
      provider.launchEnvs[launches - 1]?.CONTROL_PLANE_ALLOCATION_ID
    );

    const delivered = await stub.deliver({
      sessionId: SESSION,
      messages: [
        {
          messageId: 'message-1',
          turn: { type: 'prompt', prompt: 'hello' },
          agent: { mode: 'code', model: 'test/model' },
        },
      ],
    });
    expect(delivered).toBe('sent');
    // The one send reaches the wrapper once, and the route stays ready.
    let promptFrames = 0;
    for (
      let frame = await resumed.wrapper.next();
      frame !== null;
      frame = await resumed.wrapper.next()
    ) {
      if (frame.type === 'session.prompt') {
        promptFrames += 1;
        expect(frame.sessionId).toBe(SESSION);
        break;
      }
    }
    expect(promptFrames).toBe(1);
    // A duplicate prompt would be the next frame; none arrives.
    const duplicate = await resumed.wrapper.nextSkipping(
      ['heartbeat_ack', 'sandbox.process.credit'],
      300
    );
    expect(duplicate?.type).not.toBe('session.prompt');
    expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({ state: 'ready' });
  });

  it('keeps a no-route release from scheduling a disk release', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(600_000, {
      interactiveGraceMs: 1_209_600_000,
    });
    await prepareAndStop(stub, provider);
    // A workspace stopped before this deploy: no release record, no mark, and
    // no route for the release RPC to retire.
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
    });

    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toBeUndefined();
    expect(destroyed).toEqual([]);
  });

  it('keeps the interactive grace when a release retires one route and another interactive route remains', async () => {
    const interactiveMs = 1_209_600_000;
    const unattendedMs = 600_000;
    const { stub, provider, destroyed } = await adoptedRetained(unattendedMs, {
      interactiveGraceMs: interactiveMs,
    });
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
    });
    // Pre-deploy routes with no mark: the released one is unattended, the
    // remaining one is interactive.
    const other = 'workspace_33333333-4444-4555-8666-777777777777';
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('webhook'));
      const interactive = chatRoute('cloud-agent-web');
      writeRoute(instance['db'], {
        ...interactive,
        sessionId: other,
        spec: { ...interactive.spec, sessionId: other },
      });
    });
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(false);

    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(true);
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveMs);

    // Past the unattended deadline the disk is still retained.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(scheduled.scheduledAt + unattendedMs + 1);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([]);
      expect(await release(stub)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a legacy explicit lifetime that only the spec carries', async () => {
    const { stub, provider } = await adoptedRetained(600_000);
    // A legacy row: the column is null and the spec carries the lifetime.
    await runInDurableObject(stub, async (_instance, state) => {
      sandboxDb(state)
        .update(workspaceSpecTable)
        .set({
          idle_timeout_ms: null,
          spec_json: JSON.stringify({ ...spec(), idleTimeoutMs: 1_800_000 }),
        })
        .run();
    });
    await prepareAndStop(stub, provider);
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(
        await retainedWorkspaceReleaseBlockerFor(
          instance['db'],
          await instance['owners'].allocation.read()
        )
      ).toBe('explicit_lifetime');
    });
  });

  it('blocks the release for a preparing route and a pending retained restore', async () => {
    const { stub, provider } = await adoptedRetained(0);
    await prepareToReady(stub, provider);
    await runInDurableObject(stub, async instance => {
      const stopped = { ...(await instance['owners'].allocation.read()), kind: 'stopped' as const };
      writeRoute(instance['db'], chatRoute('webhook', 'preparing'));
      expect(await retainedWorkspaceReleaseBlockerFor(instance['db'], stopped)).toBe(
        'preparing_route'
      );
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        stopped
      );
      expect(instance['owners'].teardown.release()).toBeUndefined();

      // A restore that has not reported success yet, as after a failed resume.
      const disk = readWorkspaceSnapshotAllocation(instance['db']);
      if (!disk) throw new Error('expected a tracked disk');
      writeWorkspaceSnapshotAllocation(instance['db'], {
        ...disk,
        prepared: undefined,
        restore: { sourceAllocationId: disk.allocationId, confirmed: true, retained: true },
      });
      writeRoute(instance['db'], chatRoute('webhook'));
      expect(await retainedWorkspaceReleaseBlockerFor(instance['db'], stopped)).toBe(
        'pending_restore'
      );
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        stopped
      );
      expect(instance['owners'].teardown.release()).toBeUndefined();
    });
    expect(await release(stub)).toBeUndefined();
  });

  it('reuses the retained disk when the workspace wakes before expiry', async () => {
    const { stub, provider, destroyed, createCalls, retained, availableCalls } =
      await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    const checksBefore = availableCalls.length;
    const createsBefore = createCalls.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    await waitFor(async () => expect(await release(stub)).toBeUndefined());

    // Provider-level reuse: the create consulted the retained disk and asked
    // for no snapshot; a cold start would not keep the same disk generation.
    await waitFor(() => expect(createCalls.length).toBe(createsBefore + 1));
    expect(availableCalls.length).toBeGreaterThan(checksBefore);
    expect(createCalls.at(-1)?.snapshot).toBeUndefined();
    expect(retained).toMatchObject({ generation: GENERATION, phase: 'retained' });
    expect(destroyed).toEqual([]);
  });

  it('does not destroy a disk a newer allocation has already reserved', async () => {
    const { stub, provider, destroyed, destroyCalls } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, async (instance, state) => {
      const current = await instance['owners'].allocation.read();
      seedAllocation(state, {
        ...current,
        kind: 'creating',
        allocationId: 'new-allocation-fixture',
      });
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({ ...record, retryAt: Date.now() - 1 });
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
  });

  it('does not destroy a disk a newer provider allocation took in the same generation', async () => {
    const { stub, provider, destroyed, destroyCalls, retained } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });
    // A provider create that outlived its timeout reserves the retained disk
    // under a new allocation while the DO still reports `stopped`.
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('does not schedule a release after a newer allocation reserved the disk', async () => {
    const { stub, provider, destroyed, destroyCalls, retained } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      instance['owners'].teardown.forgetRelease();
    });
    // The reserve wins before the alarm schedules: the provider reports a
    // reserved disk, not a retained one.
    retained.phase = 'reserved';
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await runInDurableObject(stub, async instance => {
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        await instance['owners'].allocation.read()
      );
    });
    expect(await release(stub)).toBeUndefined();
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
  });

  it('refuses preparation admission when the release started after the early check', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({ ...record, startedAt: Date.now() });
    });
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'disk_recovery_pending', retryable: true },
    });
    // A restorable-disk check must report the pending release, not "no disk".
    await expect(
      runInDurableObject(stub, instance =>
        workspaceDiskCanRestore(
          instance['platform'],
          instance['db'],
          instance['owners'],
          readWorkspaceSpec(instance['db'])!
        )
      )
    ).rejects.toMatchObject({ code: 'stopping' });
  });

  it('refuses a route create with the retryable pending-disk reason', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, instance => {
      const teardown = instance['owners'].teardown;
      const record = teardown.release();
      if (!record) throw new Error('expected a scheduled release');
      teardown.putRelease({ ...record, startedAt: Date.now() });
    });
    const { spec, credentials } = buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: {
          sessionId: prepareSpec.sessionId,
          userId: USER_ID,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: { kiloSessionId: KILO_SESSION, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: 1 },
      },
      { provider: 'cloudflare-containers' }
    );
    const first = await stub.prepare({ spec, credentials });
    const second = await stub.prepare({ spec, credentials });
    expect(first).toMatchObject({ state: 'failed', reason: 'disk_recovery_pending' });
    expect(second).toMatchObject({ state: 'failed', reason: 'disk_recovery_pending' });
    // Each refusal gets its own attempt id, so recovery cannot read the second
    // refusal as the first failure and leave the new message queued.
    const firstId = first.state === 'failed' ? first.attemptId : null;
    const secondId = second.state === 'failed' ? second.attemptId : null;
    expect(firstId).not.toBe(spec.attemptId);
    expect(secondId).not.toBe(firstId);
    // The refused attach still records the interactive origin for the grace.
    await expect(
      runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).resolves.toBe(true);
  });

  it('keeps a started release through a wake and finishes it from the alarm', async () => {
    const { stub, provider, destroyed, destroyCalls, availableCalls } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'destroyed'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    const started = await release(stub);
    expect(started).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    expect(destroyed).toEqual([GENERATION]);

    // A wake between the two destroy attempts must not cancel the committed
    // teardown, and must not ask the provider about the disk either.
    const lookups = availableCalls.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(availableCalls).toHaveLength(lookups);
    expect(await release(stub)).toMatchObject({ attempts: 1, startedAt: started!.startedAt });

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    await moveReleaseDue(stub);
    await runDurableObjectAlarm(stub);
    await waitFor(async () => expect(await release(stub)).toBeUndefined());
    expect(destroyed).toEqual([GENERATION, GENERATION]);
    expect(destroyCalls).toHaveLength(2);
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('advances the retry backoff across a restart and stays idempotent', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'retryable', 'destroyed'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    const first = await release(stub);
    expect(first).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    // The first retry is 15 s out; the exact delta depends on when the claim ran.
    expect(first!.retryAt - Date.now()).toBeGreaterThan(14_000);
    expect(first!.retryAt - Date.now()).toBeLessThanOrEqual(15_000);
    expect(destroyed).toEqual([GENERATION]);

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    // Before the persisted deadline, a pass is a no-op: the backoff survived the restart.
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toMatchObject({ attempts: 1, retryAt: first!.retryAt });

    // At the persisted deadline the second attempt runs and doubles the backoff.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(first!.retryAt);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      const second = await release(stub);
      expect(second).toMatchObject({ attempts: 2, startedAt: first!.startedAt });
      expect(second!.retryAt - first!.retryAt).toBe(30_000);
      expect(destroyed).toEqual([GENERATION, GENERATION]);

      vi.setSystemTime(second!.retryAt);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([GENERATION, GENERATION, GENERATION]);
      expect(await release(stub)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances the backoff when a provider read throws', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await moveReleaseDue(stub);
    await expect(
      runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      )
    ).rejects.toThrow('provider read failed');
    const record = await release(stub);
    expect(record).toMatchObject({ attempts: 1 });
    expect(record!.retryAt).toBeGreaterThan(Date.now());
    expect(record!.startedAt).toBeUndefined();
  });

  it('keeps a last-route release successful when disk scheduling fails', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    const clearRelease = () =>
      runInDurableObject(stub, instance => {
        instance['owners'].teardown.forgetRelease();
      });
    const addRoute = () =>
      runInDurableObject(stub, instance => {
        writeRoute(instance['db'], chatRoute('webhook'));
      });

    // The release RPC removes the last route and schedules the grace period.
    await clearRelease();
    await addRoute();
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });

    // A provider read failure after the route is gone must not fail the RPC.
    await clearRelease();
    await addRoute();
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, instance => {
      expect(instance['db'].select().from(routesTable).all()).toEqual([]);
    });
  });

  it('keeps explicit workspace deletion on its immediate path', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
  });

  it('never releases a sandbox_v1 workspace with no routes', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, { contract: 'sandbox_v1' });
    await prepareAndStop(stub, provider);
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(
        await retainedWorkspaceReleaseBlockerFor(
          instance['db'],
          await instance['owners'].allocation.read()
        )
      ).toBe('sandbox_v1_workspace');
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
  });
});

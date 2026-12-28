import {
  GET as getTransitions,
  HEAD as headTransitions,
  POST as postTransitions,
} from '@/app/api/kfactory/tasks/[taskId]/transitions/route';
import {
  HEAD as headAssertions,
  POST as postAssertions,
} from '@/app/api/kfactory/tasks/[taskId]/assertions/route';
import { admitKFactoryApiRequest } from '@/lib/kfactory/api-access';
import {
  advanceKFactoryTransitionForOwner,
  assertKFactoryConditionForOwner,
  getKFactoryTaskTransitionsForOwner,
} from '@/lib/kfactory/runtime';

jest.mock('@/lib/kfactory/api-access', () => ({
  admitKFactoryApiRequest: jest.fn(),
}));
jest.mock('@/lib/kfactory/runtime', () => ({
  getKFactoryTaskTransitionsForOwner: jest.fn(),
  assertKFactoryConditionForOwner: jest.fn(),
  advanceKFactoryTransitionForOwner: jest.fn(),
}));

const taskId = '0f0d8a86-7c51-4e44-b3ab-24ad5a7f6d8f';
const allowedAdmission = {
  allowed: true as const,
  ownerId: 'user:owner-1',
  actorUserId: 'owner-1',
  workspace: {
    kind: 'personal' as const,
    ownerId: 'user:owner-1' as const,
    organizationId: null,
  },
  credential: 'bearer' as const,
};

function postRequest(url: string, body: unknown, idempotencyKey: string | null = 'key-1') {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey !== null) headers['idempotency-key'] = idempotencyKey;
  return new Request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function context() {
  return { params: Promise.resolve({ taskId }) };
}

describe('KFactory transition and assertion route contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(admitKFactoryApiRequest).mockResolvedValue(allowedAdmission);
  });

  it('maps transition and assertion read/write results and errors to HTTP responses', async () => {
    jest.mocked(getKFactoryTaskTransitionsForOwner).mockResolvedValue(null);
    const missing = await getTransitions(
      new Request(`https://app.kilo.ai/api/kfactory/tasks/${taskId}/transitions`),
      context()
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });

    jest.mocked(getKFactoryTaskTransitionsForOwner).mockRejectedValue(new Error('down'));
    const unavailable = await getTransitions(
      new Request(`https://app.kilo.ai/api/kfactory/tasks/${taskId}/transitions`),
      context()
    );
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'unavailable' });

    const transitionsUrl = `https://app.kilo.ai/api/kfactory/tasks/${taskId}/transitions`;
    const missingKey = await postTransitions(
      postRequest(transitionsUrl, { target: { kind: 'task' }, expectedVersion: 1 }, null),
      context()
    );
    expect(missingKey.status).toBe(400);
    expect(await missingKey.json()).toEqual({ error: 'invalid_idempotency_key' });

    const invalidBody = await postTransitions(
      postRequest(transitionsUrl, {
        target: { kind: 'unit', unitId: 'A' },
        expectedVersion: 1,
      }),
      context()
    );
    expect(invalidBody.status).toBe(400);
    expect(await invalidBody.json()).toEqual({ error: 'invalid_request' });

    jest.mocked(advanceKFactoryTransitionForOwner).mockResolvedValue({ status: 'not_found' });
    expect(
      (
        await postTransitions(
          postRequest(transitionsUrl, { target: { kind: 'task' }, expectedVersion: 1 }),
          context()
        )
      ).status
    ).toBe(404);

    jest.mocked(advanceKFactoryTransitionForOwner).mockResolvedValue({ status: 'stale_version' });
    expect(
      (
        await postTransitions(
          postRequest(transitionsUrl, { target: { kind: 'task' }, expectedVersion: 1 }),
          context()
        )
      ).status
    ).toBe(409);

    jest
      .mocked(advanceKFactoryTransitionForOwner)
      .mockResolvedValue({ status: 'stale_unit_version' });
    const staleUnit = await postTransitions(
      postRequest(transitionsUrl, {
        target: { kind: 'unit', unitId: 'A' },
        expectedVersion: 1,
        expectedUnitVersion: 1,
      }),
      context()
    );
    expect(staleUnit.status).toBe(409);
    expect(await staleUnit.json()).toEqual({ error: 'stale_unit_version' });

    jest
      .mocked(advanceKFactoryTransitionForOwner)
      .mockResolvedValue({ status: 'transition_not_available' });
    const unavailableTransition = await postTransitions(
      postRequest(transitionsUrl, {
        target: { kind: 'task' },
        transitionId: 'missing',
        expectedVersion: 1,
      }),
      context()
    );
    expect(unavailableTransition.status).toBe(409);
    expect(await unavailableTransition.json()).toEqual({ error: 'transition_not_available' });

    jest.mocked(advanceKFactoryTransitionForOwner).mockResolvedValue({ status: 'conflict' });
    const conflict = await postTransitions(
      postRequest(transitionsUrl, { target: { kind: 'task' }, expectedVersion: 1 }),
      context()
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'idempotency_conflict' });

    const response = {
      fired: true as const,
      taskId,
      taskVersion: 2,
      currentRevisionId: '7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a',
      target: { kind: 'task' as const },
      transition: { id: 'complete', from: 'open', to: 'done', priority: 1 },
      state: 'done',
      taskState: 'done',
      unitVersion: null,
      firedAt: '2026-12-24T19:21:00.000Z',
      evidence: [],
      dependencyWaitingReasons: [],
      drift: [],
    };
    jest.mocked(advanceKFactoryTransitionForOwner).mockResolvedValue({
      status: 'applied',
      response,
    });
    const applied = await postTransitions(
      postRequest(transitionsUrl, { target: { kind: 'task' }, expectedVersion: 1 }),
      context()
    );
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual(response);

    const assertionsUrl = `https://app.kilo.ai/api/kfactory/tasks/${taskId}/assertions`;
    jest.mocked(assertKFactoryConditionForOwner).mockResolvedValue({
      status: 'stale_assertion_version',
    });
    const staleAssertion = await postAssertions(
      postRequest(assertionsUrl, {
        target: { kind: 'task' },
        conditionId: 'manual-gate',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }),
      context()
    );
    expect(staleAssertion.status).toBe(409);
    expect(await staleAssertion.json()).toEqual({ error: 'stale_assertion_version' });

    const assertion = {
      id: '72d04c09-0a53-4420-bd75-0f0f5d7dbe18',
      taskId,
      taskVersion: 1,
      target: { kind: 'task' as const },
      conditionId: 'manual-gate',
      implementation: 'manual:assertion' as const,
      asserted: true,
      version: 1,
      namespace: 'planning' as const,
      simulation: null,
      createdBy: 'owner-1',
      createdAt: '2026-12-24T19:20:00.000Z',
    };
    jest.mocked(assertKFactoryConditionForOwner).mockResolvedValue({
      status: 'applied',
      response: assertion,
    });
    const created = await postAssertions(
      postRequest(assertionsUrl, {
        target: { kind: 'task' },
        conditionId: 'manual-gate',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }),
      context()
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual(assertion);

    expect(headTransitions().status).toBe(405);
    expect(headAssertions().status).toBe(405);
  });

  it('forwards workspace owner and acting user separately when creating an assertion', async () => {
    const ownerId = 'user:workspace-owner';
    const actorUserId = 'member-actor';
    jest.mocked(admitKFactoryApiRequest).mockResolvedValue({
      ...allowedAdmission,
      ownerId,
      actorUserId,
    });
    jest.mocked(assertKFactoryConditionForOwner).mockResolvedValue({
      status: 'applied',
      response: {
        id: '72d04c09-0a53-4420-bd75-0f0f5d7dbe18',
        taskId,
        taskVersion: 1,
        target: { kind: 'task' },
        conditionId: 'manual-gate',
        implementation: 'manual:assertion',
        asserted: true,
        version: 1,
        namespace: 'planning',
        simulation: null,
        createdBy: actorUserId,
        createdAt: '2026-12-24T19:20:00.000Z',
      },
    });

    const response = await postAssertions(
      postRequest(
        `https://app.kilo.ai/api/kfactory/tasks/${taskId}/assertions`,
        {
          target: { kind: 'task' },
          conditionId: 'manual-gate',
          asserted: true,
          expectedVersion: 1,
          expectedAssertionVersion: 0,
        },
        'key-actor'
      ),
      context()
    );

    expect(response.status).toBe(201);
    expect(assertKFactoryConditionForOwner).toHaveBeenCalledTimes(1);
    expect(assertKFactoryConditionForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      taskId,
      'key-actor',
      {
        target: { kind: 'task' },
        conditionId: 'manual-gate',
        asserted: true,
        expectedVersion: 1,
        expectedAssertionVersion: 0,
      }
    );
  });

  it('forwards workspace owner and acting user separately when advancing a transition', async () => {
    const ownerId = 'org:workspace-owner';
    const actorUserId = 'member-actor';
    const input = {
      target: { kind: 'task' as const },
      transitionId: 'complete',
      expectedVersion: 1,
    };
    const response = {
      fired: true as const,
      taskId,
      taskVersion: 2,
      currentRevisionId: '7d567b62-4b9a-4a5e-a65e-4d4d478b1a2a',
      target: { kind: 'task' as const },
      transition: { id: 'complete', from: 'open', to: 'done', priority: 1 },
      state: 'done',
      taskState: 'done',
      unitVersion: null,
      firedAt: '2026-12-24T19:21:00.000Z',
      evidence: [],
      dependencyWaitingReasons: [],
      drift: [],
    };
    jest.mocked(admitKFactoryApiRequest).mockResolvedValue({
      ...allowedAdmission,
      ownerId,
      actorUserId,
      workspace: {
        kind: 'organization',
        ownerId: 'org:workspace-owner',
        organizationId: 'org-1',
      },
    });
    jest.mocked(advanceKFactoryTransitionForOwner).mockResolvedValue({
      status: 'applied',
      response,
    });

    const result = await postTransitions(
      postRequest(
        `https://app.kilo.ai/api/kfactory/tasks/${taskId}/transitions`,
        input,
        'key-actor'
      ),
      context()
    );

    expect(result.status).toBe(200);
    expect(await result.json()).toEqual(response);
    expect(advanceKFactoryTransitionForOwner).toHaveBeenCalledTimes(1);
    expect(advanceKFactoryTransitionForOwner).toHaveBeenCalledWith(
      ownerId,
      actorUserId,
      taskId,
      'key-actor',
      input
    );
  });
});

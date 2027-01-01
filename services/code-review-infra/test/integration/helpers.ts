/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
import { env, runInDurableObject } from 'cloudflare:test';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { serviceClaims, signToken, type TestSigner } from '@kilocode/sts-contracts/testing';
import {
  CODE_REVIEW_STS_AUDIENCE,
  REVIEW_ROUTES,
  type ReviewRouteName,
} from '../../src/backend-auth';
import type { CodeReviewOrchestrator } from '../../src/code-review-orchestrator';
import type { CodeReview, Owner, SessionInput } from '../../src/types';

export function getReviewStub(name = `review-${crypto.randomUUID()}`) {
  const id = env.CODE_REVIEW_ORCHESTRATOR.idFromName(name);
  return env.CODE_REVIEW_ORCHESTRATOR.get(id);
}

export function sessionInput(): SessionInput {
  return {
    gitUrl: 'https://example.test/repo.git',
    prompt: 'Review this pull request',
    mode: 'code',
    model: 'test-model',
    upstreamBranch: 'main',
  };
}

export function personalOwner(): Owner {
  return { type: 'user', id: 'user-id', userId: 'user-id' };
}

export function codeReview(overrides: Partial<CodeReview> = {}): CodeReview {
  return {
    reviewId: `review-${crypto.randomUUID()}`,
    attemptId: crypto.randomUUID(),
    authToken: 'test-auth-token',
    sessionInput: sessionInput(),
    owner: personalOwner(),
    status: 'queued',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

export function trpcSuccess(data: unknown): Response {
  return Response.json({ result: { data } });
}

export async function signedReviewHeaders(
  signer: TestSigner,
  route: ReviewRouteName,
  init?: RequestInit
): Promise<Headers> {
  const token = await signToken(
    signer,
    serviceClaims({
      issuer: LOCAL_STS_ISSUER,
      environment: 'development',
      workload: 'web',
      audience: CODE_REVIEW_STS_AUDIENCE,
      scope: REVIEW_ROUTES[route].scope,
    })
  );
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return headers;
}

export async function storedReview(stub: DurableObjectStub<CodeReviewOrchestrator>) {
  return runInDurableObject(stub, async (_instance: CodeReviewOrchestrator, state) =>
    state.storage.get<CodeReview>('state')
  );
}

// @jest-needs-db
import { beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';
import {
  createBearerCallerForRouter,
  createCallerForRouter,
  createNativeCallerForRouter,
  createSessionCallerForRouter,
  createUtsBearerCallerForRouter,
} from './router-test-caller';

const probeRouter = createTRPCRouter({
  context: baseProcedure.query(({ ctx }) => ({
    userId: ctx.user.id,
    deviceSessionId: ctx.deviceSessionId ?? null,
    controlPlaneStartedAt: ctx.controlPlaneStartedAt ?? null,
    credential: ctx.credential ?? null,
    authViaToken: ctx.authViaToken ?? null,
    webSessionId: ctx.webSessionId ?? null,
    webSessionPepper: ctx.webSessionPepper ?? null,
    browserSessionFamily: ctx.browserSessionFamily ?? null,
    scopedUtsBrowserSession: ctx.scopedUtsBrowserSession ?? null,
    utsBrowserSession: ctx.utsBrowserSession ?? null,
    interactiveUtsBrowser: ctx.interactiveUtsBrowser ?? null,
    userBearerFamily: ctx.userBearerFamily ?? null,
    userBearerClientId: ctx.userBearerClientId ?? null,
    utsInteractiveSso: ctx.utsInteractiveSso ?? null,
    signedOrganizationId: ctx.signedOrganizationId ?? null,
    utsSignedOrganizationId: ctx.utsSignedOrganizationId ?? null,
    utsPersonalScopeOnly: ctx.utsPersonalScopeOnly ?? null,
    browserSso: ctx.browserSso ?? null,
    authorization: ctx.headersList?.get('authorization') ?? null,
    customHeader: ctx.headersList?.get('x-test') ?? null,
  })),
});

let user: User;

beforeAll(async () => {
  user = await insertTestUser({
    google_user_email: `router-test-caller-${crypto.randomUUID()}@example.com`,
    google_user_name: 'Router Test Caller',
  });
});

describe('router-test-caller', () => {
  it('keeps router-test-caller free of any rootRouter static import', () => {
    const source = readFileSync(join(__dirname, 'router-test-caller.ts'), 'utf8');
    expect(source).not.toContain('root-router');
  });

  it('binds the default caller context with a bearer token and device fields', async () => {
    const caller = await createCallerForRouter(probeRouter, user.id, {
      deviceSessionId: 'device-1',
      controlPlaneStartedAt: 1234,
      headers: { 'x-test': 'value' },
    });

    const context = await caller.context();
    expect(context).toMatchObject({
      userId: user.id,
      deviceSessionId: 'device-1',
      controlPlaneStartedAt: 1234,
      customHeader: 'value',
    });
    expect(context.authorization).toMatch(/^Bearer .+/);
  });

  it('builds a browser session caller with session and UTS browser provenance', async () => {
    const sessionCaller = await createSessionCallerForRouter(probeRouter, user.id);
    await expect(sessionCaller.context()).resolves.toMatchObject({
      userId: user.id,
      credential: 'session',
      authViaToken: false,
      webSessionId: 'test-web-session',
      webSessionPepper: user.web_session_pepper,
      browserSessionFamily: null,
      scopedUtsBrowserSession: null,
      browserSso: null,
    });

    const ssoCaller = await createSessionCallerForRouter(probeRouter, user.id, {
      browserSso: { ssoOrganizationId: 'org-sso' },
    });
    await expect(ssoCaller.context()).resolves.toMatchObject({
      browserSso: { ssoOrganizationId: 'org-sso' },
    });

    const utsSession = { id: 'mint-session' };
    const utsCaller = await createSessionCallerForRouter(probeRouter, user.id, {
      browserSessionFamily: 'uts',
      webSessionId: 'web-session-2',
      interactiveUtsBrowser: true,
      utsBrowserSession: utsSession as never,
      headers: { 'x-test': 'uts' },
    });
    await expect(utsCaller.context()).resolves.toMatchObject({
      credential: 'uts_session',
      authViaToken: false,
      webSessionId: 'web-session-2',
      browserSessionFamily: 'uts',
      scopedUtsBrowserSession: true,
      interactiveUtsBrowser: true,
      utsBrowserSession: utsSession,
      customHeader: 'uts',
    });
  });

  it('builds a UTS bearer caller with its provenance fields', async () => {
    const caller = await createUtsBearerCallerForRouter(probeRouter, user.id, {
      userBearerClientId: 'client-1',
      utsInteractiveSso: { amr: ['pwd'], ssoOrganizationId: 'org-sso' },
      signedOrganizationId: 'org-signed',
      utsSignedOrganizationId: 'org-legacy',
      utsPersonalScopeOnly: true,
    });

    const context = await caller.context();
    expect(context).toMatchObject({
      userId: user.id,
      credential: 'human_bearer',
      authViaToken: true,
      userBearerFamily: 'uts',
      userBearerClientId: 'client-1',
      utsInteractiveSso: { amr: ['pwd'], ssoOrganizationId: 'org-sso' },
      signedOrganizationId: 'org-signed',
      utsSignedOrganizationId: 'org-legacy',
      utsPersonalScopeOnly: true,
    });
    expect(context.authorization).toMatch(/^Bearer .+/);
  });

  it('builds bearer and native callers', async () => {
    const bearerCaller = await createBearerCallerForRouter(probeRouter, user.id);
    const bearerContext = await bearerCaller.context();
    expect(bearerContext).toMatchObject({
      credential: 'human_bearer',
      authViaToken: true,
    });
    expect(bearerContext.authorization).toMatch(/^Bearer .+/);

    const nativeCaller = await createNativeCallerForRouter(probeRouter, user.id, 'device-2');
    const nativeContext = await nativeCaller.context();
    expect(nativeContext).toMatchObject({
      deviceSessionId: 'device-2',
      credential: 'human_bearer',
      authViaToken: true,
    });
    expect(nativeContext.authorization).toMatch(/^Bearer .+/);
  });

  it('throws when the test user does not exist', async () => {
    await expect(createCallerForRouter(probeRouter, crypto.randomUUID())).rejects.toThrow(
      'Test user not found:'
    );
  });
});

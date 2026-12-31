import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { useProviderPrSheetRoute } from './provider-pr-sheet-route';
import { type ProviderPrScope, ProviderPrScopeProvider } from './provider-pr-ref';

const route = vi.hoisted((): { segments: string[] } => ({ segments: [] }));

vi.mock('expo-router', () => ({ useSegments: () => route.segments }));
// The hook under test does not read tRPC; the module imports it for the
// overview helper, whose real client pulls the app's native runtime.
vi.mock('@/lib/trpc', () => ({ useTRPC: () => ({}) }));

type RouteParams = Parameters<typeof useProviderPrSheetRoute>[0];
type ResolvedRoute = ReturnType<typeof useProviderPrSheetRoute>;

const PROVIDER_SEGMENTS = ['(app)', 'pr-review', '[platform]', '[...identity]', 'merge'];
const GITHUB_SEGMENTS = ['(app)', 'pr-review', '[owner]', '[repo]', '[number]', 'merge'];

function resolveOnce(params: RouteParams, scope?: ProviderPrScope): ResolvedRoute {
  const routes: ResolvedRoute[] = [];
  function Probe() {
    routes.push(useProviderPrSheetRoute(params));
    return null;
  }
  const element = scope ? (
    <ProviderPrScopeProvider value={scope}>
      <Probe />
    </ProviderPrScopeProvider>
  ) : (
    <Probe />
  );
  let renderer: ReactTestRenderer | null = null;
  act(() => {
    renderer = TestRenderer.create(element);
  });
  act(() => {
    renderer?.unmount();
  });
  const resolved = routes[0];
  if (resolved === undefined) {
    throw new Error('the route hook did not render');
  }
  return resolved;
}

beforeEach(() => {
  route.segments = [];
});

describe('provider sheet route shape', () => {
  it('ignores crafted provider query params on a GitHub sheet route', () => {
    route.segments = GITHUB_SEGMENTS;
    const resolved = resolveOnce({
      owner: 'org',
      repo: 'repo',
      number: '42',
      platform: 'gitlab',
      identity: ['group', 'repo', '12'],
      instance: 'https://gitlab.example.com',
    });
    expect(resolved.providerRef).toBeNull();
    expect(resolved.providerTriple).toBeNull();
    expect(resolved.owner).toBe('org');
    expect(resolved.repo).toBe('repo');
    expect(resolved.number).toBe(42);
    expect(resolved.eyebrow).toBe('org/repo#42');
    expect(resolved.scopeFallback).toEqual({ owner: 'org', repo: 'repo', number: 42 });
  });

  it('ignores crafted GitHub query params on a provider sheet route', () => {
    route.segments = PROVIDER_SEGMENTS;
    const resolved = resolveOnce({
      platform: 'gitlab',
      identity: ['group', 'repo', '12'],
      owner: 'spoofed',
      repo: 'wrong',
      number: '99',
    });
    expect(resolved.providerRef).toMatchObject({
      platform: 'gitlab',
      projectPath: 'group/repo',
      mrIid: 12,
    });
    expect(resolved.owner).toBe('group');
    expect(resolved.repo).toBe('repo');
    expect(resolved.number).toBe(12);
    expect(resolved.eyebrow).toBe('group/repo!12');
  });

  it('does not fall back to injected GitHub query params when a provider route is malformed', () => {
    route.segments = PROVIDER_SEGMENTS;
    const resolved = resolveOnce({ owner: 'org', repo: 'repo', number: '42' });
    expect(resolved.providerRef).toBeNull();
    expect(resolved.identityValid).toBe(false);
    expect(resolved.owner).toBe('');
    expect(resolved.repo).toBe('');
    expect(resolved.number).toBe(0);
    expect(resolved.eyebrow).toBeUndefined();
  });

  it('discriminates resolved route segments as well as route patterns', () => {
    route.segments = ['(app)', 'pr-review', 'org', 'repo', '42', 'merge'];
    const github = resolveOnce({
      owner: 'org',
      repo: 'repo',
      number: '42',
      platform: 'gitlab',
      identity: ['group', 'repo', '12'],
    });
    expect(github.eyebrow).toBe('org/repo#42');

    route.segments = ['(app)', 'pr-review', 'bitbucket', 'ws', 'repo', '7', 'merge'];
    const provider = resolveOnce({
      platform: 'bitbucket',
      identity: ['ws', 'repo', '7'],
      owner: 'org',
      repo: 'repo',
      number: '42',
    });
    expect(provider.eyebrow).toBe('ws/repo#7');
  });

  it('derives the sheet identity from the mounted provider scope instead of local params', () => {
    route.segments = PROVIDER_SEGMENTS;
    const resolved = resolveOnce(
      {
        platform: 'gitlab',
        identity: ['spoofed', 'project', '99'],
        owner: 'wrong',
        repo: 'wrong',
        number: '99',
        instance: 'https://wrong.example.com',
      },
      {
        ref: {
          platform: 'gitlab',
          projectPath: 'group/sub/repo',
          mrIid: 12,
          instanceHint: 'https://gitlab.example.com',
        },
        organizationId: 'org-1',
      }
    );
    expect(resolved.providerRef).toEqual({
      platform: 'gitlab',
      projectPath: 'group/sub/repo',
      mrIid: 12,
      instanceHint: 'https://gitlab.example.com',
    });
    expect(resolved.providerTriple).toEqual({ owner: 'group/sub', repo: 'repo', number: 12 });
    expect(resolved.owner).toBe('group/sub');
    expect(resolved.repo).toBe('repo');
    expect(resolved.number).toBe(12);
    expect(resolved.identityValid).toBe(true);
    expect(resolved.eyebrow).toBe('group/sub/repo!12');
    expect(resolved.scopeFallback).toEqual({ owner: 'group/sub', repo: 'repo', number: 12 });
  });

  it('keeps the resolved route stable across renders with a fresh catch-all identity array', () => {
    route.segments = PROVIDER_SEGMENTS;
    const routes: ResolvedRoute[] = [];
    function Probe() {
      const resolved = useProviderPrSheetRoute({
        platform: 'gitlab',
        identity: ['group', 'repo', '12'],
      });
      routes.push(resolved);
      return null;
    }
    let renderer: ReactTestRenderer | null = null;
    act(() => {
      renderer = TestRenderer.create(<Probe />);
    });
    act(() => {
      renderer?.update(<Probe />);
    });
    expect(routes).toHaveLength(2);
    expect(routes[1]).toBe(routes[0]);
    act(() => {
      renderer?.unmount();
    });
  });
});

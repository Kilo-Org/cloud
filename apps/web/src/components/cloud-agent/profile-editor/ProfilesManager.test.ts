/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as ProfilesManagerModule from './ProfilesManager';
import type { ProfileDetailPane } from './ProfileDetailPane';
import type { ProfileMetadata, ProfileMetadataWithOwner } from '@/hooks/useCloudAgentProfiles';

const mockCanManage = jest.fn<() => { data?: { canManage: boolean }; error?: Error }>();
const mockProfiles = jest.fn<() => { data: ProfileMetadata[] }>(() => ({ data: [] }));
const mockCombinedProfiles = jest.fn<
  () => {
    data?: {
      orgProfiles: ProfileMetadataWithOwner[];
      personalProfiles: ProfileMetadataWithOwner[];
    };
    isLoading?: boolean;
  }
>();
const mockSummaryProfiles = jest.fn(() => ({ data: [] }));
const mockSummaryCombinedProfiles = jest.fn(() => ({ data: undefined }));
const mockDetailPane = jest.fn<(props: ComponentProps<typeof ProfileDetailPane>) => null>(
  () => null
);
const mockCreateProfile =
  jest.fn<(input: { name: string; organizationId?: string }) => Promise<{ id: string }>>();
const mockToastError = jest.fn();

const personalProfile: ProfileMetadataWithOwner = {
  id: 'profile-1',
  name: 'My Profile',
  ownerType: 'user',
  description: null,
  isDefault: false,
  createdAt: '2026-04-29T00:00:00.000Z',
  updatedAt: '2026-04-29T00:00:00.000Z',
};

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useCloudAgentSettings: () => mockCanManage(),
}));

jest.mock('sonner', () => ({ toast: { error: mockToastError, success: jest.fn() } }));

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useCombinedProfileMetadata: () => mockCombinedProfiles(),
  useProfileMetadata: () => mockProfiles(),
  useCombinedProfiles: () => mockSummaryCombinedProfiles(),
  useProfiles: () => mockSummaryProfiles(),
  useCombinedProfileMutations: () => ({ createProfile: { mutateAsync: mockCreateProfile } }),
  useProfileMutations: () => ({ createProfile: { mutateAsync: mockCreateProfile } }),
}));

jest.mock('./ProfileDetailPane', () => ({
  ProfileDetailPane: (props: ComponentProps<typeof ProfileDetailPane>) => mockDetailPane(props),
}));

const { ProfilesManager } = require('./ProfilesManager') as typeof ProfilesManagerModule;

Object.assign(globalThis, { React });

function renderManager(props: ComponentProps<typeof ProfilesManager>): string {
  return renderToStaticMarkup(createElement(ProfilesManager, props));
}

beforeEach(() => {
  mockCanManage.mockReset().mockReturnValue({});
  mockProfiles.mockReset().mockReturnValue({ data: [] });
  mockCombinedProfiles
    .mockReset()
    .mockReturnValue({ data: { orgProfiles: [], personalProfiles: [] } });
  mockSummaryProfiles.mockClear();
  mockSummaryCombinedProfiles.mockClear();
  mockDetailPane.mockClear();
});

describe('ProfilesManager profile queries', () => {
  it('uses the metadata-only personal query without collection counts', () => {
    mockProfiles.mockReturnValue({ data: [personalProfile] });

    renderManager({ owner: 'user' });

    expect(mockProfiles).toHaveBeenCalled();
    expect(mockSummaryProfiles).not.toHaveBeenCalled();
  });

  it('uses the metadata-only organization query without collection counts', () => {
    mockCombinedProfiles.mockReturnValue({
      data: { orgProfiles: [personalProfile], personalProfiles: [] },
    });

    renderManager({ owner: 'organization', organizationId: 'org-1' });

    expect(mockCombinedProfiles).toHaveBeenCalled();
    expect(mockSummaryCombinedProfiles).not.toHaveBeenCalled();
  });
});

describe('ProfilesManager owner scope', () => {
  it('shows profile names without abbreviated collection counts', () => {
    mockProfiles.mockReturnValue({ data: [personalProfile] });

    const markup = renderManager({ owner: 'user' });

    expect(markup).toContain('My Profile');
    expect(markup).not.toContain('2v');
    expect(markup).not.toContain('1m');
    expect(markup).not.toContain('6s');
  });

  it.each([
    ['organization', 'Team Profile', 'My Profile'],
    ['user', 'My Profile', 'Team Profile'],
  ] as const)('only lists %s profiles in an organization workspace', (owner, shown, hidden) => {
    mockCombinedProfiles.mockReturnValue({
      data: {
        orgProfiles: [
          {
            ...personalProfile,
            id: 'org-profile',
            name: 'Team Profile',
            ownerType: 'organization',
          },
        ],
        personalProfiles: [personalProfile],
      },
    });

    const markup = renderManager({ owner, organizationId: 'org-1' });

    expect(markup).toContain(shown);
    expect(markup).not.toContain(hidden);
  });

  it('opens an organization profile by ID before the list loads', () => {
    mockCombinedProfiles.mockReturnValue({ isLoading: true });

    renderManager({
      owner: 'organization',
      organizationId: 'org-1',
      initialSelectedProfileId: 'org-profile',
    });

    expect(mockDetailPane).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: 'org-profile',
        ownerType: 'organization',
        organizationId: 'org-1',
      })
    );
  });
});

describe('ProfilesManager creation permissions', () => {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  let root: Root;
  let container: HTMLElement;
  let restoreGlobals: () => void;

  beforeEach(async () => {
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    document.oninput = null;
    const globals = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    restoreGlobals = () => void Object.assign(globalThis, previous);
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    mockCreateProfile.mockReset().mockResolvedValue({ id: 'created-profile' });
    mockToastError.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    restoreGlobals();
  });

  function openCreationWithValidName(owner: ComponentProps<typeof ProfilesManager>['owner']) {
    act(() => {
      root.render(
        createElement(ProfilesManager, { owner, organizationId: 'org-1', openToNewProfile: true })
      );
    });
    const name = container.querySelector('input');
    const create = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Create'
    );
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!name || !create || !setter) throw new Error('Missing profile creation controls');
    act(() => {
      setter.call(name, 'New QA profile');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(name.getAttribute('value')).toBe('New QA profile');
    return { name, create };
  }

  it.each([
    ['organization', true, 'org-1'],
    ['user', false, undefined],
  ] as const)('submits the profile in %s scope', async (owner, canManage, organizationId) => {
    mockCanManage.mockReturnValue({ data: { canManage } });
    const { create } = openCreationWithValidName(owner);

    expect(create.disabled).toBe(false);
    await act(async () => create.click());

    expect(mockCreateProfile).toHaveBeenCalledTimes(1);
    expect(mockCreateProfile).toHaveBeenCalledWith({
      name: 'New QA profile',
      description: undefined,
      organizationId,
    });
  });

  function renderAndFindNewProfileButton(
    props: ComponentProps<typeof ProfilesManager>
  ): HTMLButtonElement {
    act(() => {
      root.render(createElement(ProfilesManager, props));
    });
    const button = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === 'New profile'
    );
    if (!button) throw new Error('Missing New profile button');
    return button;
  }

  it.each([
    [
      'member or billing manager',
      { data: { canManage: false } },
      'Only organization owners and admins can create organization profiles.',
    ],
    ['loading', {}, 'Checking organization permissions...'],
    [
      'failed permission query',
      { error: new Error('Permission lookup failed') },
      'Could not check organization permissions.',
    ],
  ])('disables the New profile action for %s', (_state, permissions, message) => {
    mockCanManage.mockReturnValue(permissions);
    const button = renderAndFindNewProfileButton({
      owner: 'organization',
      organizationId: 'org-1',
    });

    expect(button.disabled).toBe(true);
    expect(
      document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent
    ).toBe(message);

    act(() => button.click());
    expect(container.textContent).not.toContain('New Profile');
    expect(container.querySelector('input')).toBeNull();
  });

  it.each([
    ['organization', { data: { canManage: true } }, 'org-1'],
    ['user', {}, undefined],
  ] as const)('enables New profile in %s scope', (owner, permissions, organizationId) => {
    mockCanManage.mockReturnValue(permissions);
    const button = renderAndFindNewProfileButton({ owner, organizationId });

    expect(button.disabled).toBe(false);
    expect(button.hasAttribute('aria-describedby')).toBe(false);

    act(() => button.click());
    expect(container.textContent).toContain('New Profile');
    expect(container.querySelector('input')).not.toBeNull();
  });

  it.each([
    [
      'member or billing manager',
      { data: { canManage: false } },
      'Only organization owners and admins can create organization profiles.',
    ],
    ['loading', {}, 'Checking organization permissions...'],
    [
      'failed permission query',
      { error: new Error('Permission lookup failed') },
      'Could not check organization permissions.',
    ],
    [
      'failed refetch with cached permissions',
      { data: { canManage: true }, error: new Error('Permission lookup failed') },
      'Could not check organization permissions.',
    ],
  ])('blocks organization creation for %s', async (_state, permissions, message) => {
    mockCanManage.mockReturnValue(permissions);
    const { name, create } = openCreationWithValidName('organization');

    expect(create.disabled).toBe(true);
    expect(
      document.getElementById(create.getAttribute('aria-describedby') ?? '')?.textContent
    ).toBe(message);
    await act(async () => {
      create.click();
      name.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true }), { key: 'Enter' }));
    });
    expect(mockCreateProfile).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(message);
  });
});

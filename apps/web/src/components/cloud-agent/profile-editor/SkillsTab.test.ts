/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { afterEach, beforeEach, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SkillsTabModule from './SkillsTab';
import type * as SkillArchiveModule from './skill-archive';
import type { ExtractedSkill } from './skill-archive';
import type { ProfileSkill } from '@/hooks/useCloudAgentProfiles';

type SkillCreateInput = {
  profileId: string;
  organizationId: string | undefined;
  name: string;
  description?: string;
  rawMarkdown: string;
  files?: Record<string, string>;
};

const mockToast = {
  success: jest.fn<(message: string) => void>(),
  error: jest.fn<(message: string) => void>(),
};
jest.mock('sonner', () => ({ toast: mockToast }));

const mockCreateRawSkill = jest.fn<(input: SkillCreateInput) => Promise<unknown>>();
const mockTrpcClient = {
  agentProfiles: {
    createCustomSkill: {
      mutate: mockCreateRawSkill,
    },
  },
};
jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => mockTrpcClient,
}));

const mockInvalidateProfile =
  jest.fn<(profileId: string, collections?: string[]) => Promise<void>>();
const mockMutations = {
  createCustomSkill: { mutateAsync: jest.fn<(input: unknown) => Promise<unknown>>() },
  createSkillsShSkill: { mutateAsync: jest.fn(), isPending: false },
  deleteSkill: { mutateAsync: jest.fn() },
  setSkillEnabled: { mutateAsync: jest.fn(), isPending: false },
  invalidateProfile: mockInvalidateProfile,
};
const mockUseProfileMutations = jest.fn(() => mockMutations);

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMutations: () => mockUseProfileMutations(),
}));

const mockExtractSkillZip = jest.fn<(file: { name: string }) => Promise<ExtractedSkill>>();
jest.mock('./skill-archive', () => {
  const actual = jest.requireActual<typeof SkillArchiveModule>('./skill-archive');
  return {
    ...actual,
    extractSkillZip: (file: { name: string }) => mockExtractSkillZip(file),
  };
});

const { SkillsTab, skillsShSourceError, skillsShSubmitError } =
  require('./SkillsTab') as typeof SkillsTabModule;

Object.assign(globalThis, { React });

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown>;
    document: Document;
  };
};

function installDom(): {
  container: HTMLElement;
  window: Record<string, unknown>;
  cleanup: () => void;
} {
  const requireFromNext = createRequire(require.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const domWindow = window as unknown as {
    HTMLElement: typeof HTMLElement;
    HTMLInputElement: typeof HTMLInputElement;
    Element: typeof Element;
    Node: typeof Node;
    Text: typeof Text;
    Comment: typeof Comment;
    DocumentFragment: typeof DocumentFragment;
    Document: typeof Document;
    SVGElement: typeof SVGElement;
    Event: typeof Event;
    CustomEvent: typeof CustomEvent;
    navigator: Navigator;
  };
  document.oninput = null;
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: new URL('https://example.test/'),
      configurable: true,
    });
  }
  const replacements = {
    React,
    window,
    document,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    Element: domWindow.Element,
    Node: domWindow.Node,
    Text: domWindow.Text,
    Comment: domWindow.Comment,
    DocumentFragment: domWindow.DocumentFragment,
    Document: domWindow.Document,
    SVGElement: domWindow.SVGElement,
    Event: domWindow.Event,
    CustomEvent: domWindow.CustomEvent,
    navigator: domWindow.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const container = document.getElementById('root');
  if (!container) throw new Error('Test root missing');
  const previous = new Map(
    Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globals, key)])
  );
  Object.assign(globals, replacements);
  return {
    container,
    window,
    cleanup: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else Reflect.deleteProperty(globals, key);
      }
    },
  };
}

function renderSkillsTab(skills: ProfileSkill[], readOnly = false): string {
  return renderToStaticMarkup(
    createElement(SkillsTab, {
      profileId: 'profile-1',
      organizationId: undefined,
      skills,
      readOnly,
    })
  );
}

function skill(overrides: Partial<ProfileSkill>): ProfileSkill {
  return {
    id: 'skill-1',
    name: 'skill',
    description: null,
    sourceType: 'custom',
    sourceUrl: null,
    rawMarkdown: '',
    files: {},
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type ControlledVoid = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
};

function controllable(): ControlledVoid {
  let resolvePromise!: () => void;
  let rejectPromise!: (reason?: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const control: ControlledVoid = {
    promise,
    settled: false,
    resolve: () => {
      if (control.settled) return;
      control.settled = true;
      resolvePromise();
    },
    reject: reason => {
      if (control.settled) return;
      control.settled = true;
      rejectPromise(reason);
    },
  };
  return control;
}

function zipFile(name: string) {
  return {
    name,
    size: 128,
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function extractedSkill(overrides: Partial<ExtractedSkill> = {}): ExtractedSkill {
  return {
    rawMarkdown: '# Alpha\n',
    files: { 'notes.txt': 'alpha notes' },
    fileCount: 1,
    totalBytes: 11,
    frontmatterName: 'alpha',
    frontmatterDescription: 'Alpha description',
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

type TabProps = {
  profileId?: string;
  organizationId?: string;
  skills?: ProfileSkill[];
  readOnly?: boolean;
};

type Mounted = {
  container: HTMLElement;
  rerender: (props: TabProps) => Promise<void>;
  unmount: () => void;
  cleanup: () => void;
};

const mountedCleanups: Array<() => void> = [];

afterEach(() => {
  while (mountedCleanups.length > 0) mountedCleanups.pop()?.();
});

async function mountSkillsTab(props: TabProps = {}): Promise<Mounted> {
  const dom = installDom();
  const { createRoot } = await import('react-dom/client');
  let root: Root | undefined;
  const currentProps: TabProps = { ...props };
  const render = async () => {
    await act(async () => {
      if (!root) root = createRoot(dom.container);
      root.render(
        createElement(SkillsTab, {
          profileId: currentProps.profileId ?? 'profile-1',
          organizationId: currentProps.organizationId,
          skills: currentProps.skills ?? [],
          readOnly: currentProps.readOnly ?? false,
        })
      );
    });
  };
  await render();
  const rerender = async (nextProps: TabProps) => {
    Object.assign(currentProps, nextProps);
    await render();
  };
  const unmount = () => {
    const current = root;
    root = undefined;
    if (current) {
      act(() => current.unmount());
    }
  };
  const cleanup = () => {
    unmount();
    dom.cleanup();
  };
  mountedCleanups.push(cleanup);
  return { container: dom.container, rerender, unmount, cleanup };
}

async function dropFiles(mounted: Mounted, files: Array<{ name: string }>) {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      files,
      items: files.map(() => ({ kind: 'file' })),
      dropEffect: 'copy',
    },
  });
  await act(async () => {
    mounted.container.firstElementChild?.dispatchEvent(event);
    await Promise.resolve();
  });
}

async function waitForImportingToFinish(mounted: Mounted) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await flush();
    if (!mounted.container.textContent?.includes('Importing skill')) return;
  }
  throw new Error('Skill import did not finish');
}

describe('SkillsTab', () => {
  beforeEach(() => {
    mockUseProfileMutations.mockClear();
    mockMutations.createCustomSkill.mutateAsync.mockReset();
    mockMutations.createCustomSkill.mutateAsync.mockResolvedValue(undefined);
    mockMutations.createSkillsShSkill.mutateAsync.mockReset();
    mockMutations.deleteSkill.mutateAsync.mockReset();
    mockMutations.setSkillEnabled.mutateAsync.mockReset();
    mockInvalidateProfile.mockReset();
    mockInvalidateProfile.mockResolvedValue(undefined);
    mockExtractSkillZip.mockReset();
    mockCreateRawSkill.mockReset();
    mockCreateRawSkill.mockResolvedValue(undefined);
    mockToast.success.mockReset();
    mockToast.error.mockReset();
  });

  it('maps invalid skills.sh sources to readable validation copy', () => {
    expect(skillsShSourceError('')).toBe('Enter a skills.sh source.');
    expect(skillsShSourceError('not a source')).toContain('owner/repo@skill');
    expect(skillsShSourceError('https://evil.example/owner/repo/skill')).toContain(
      'owner/repo@skill'
    );
    expect(skillsShSourceError('owner/repo@skill')).toBeNull();
    expect(skillsShSourceError('https://skills.sh/owner/repo/skill')).toBeNull();
    expect(skillsShSubmitError(new Error('[{"code":"custom","message":"Invalid"}]'))).toBe(
      'Could not add skill. Check the skills.sh reference and try again.'
    );
    expect(skillsShSubmitError(new Error('Profiles are limited to 50 skills'))).toBe(
      'Profiles are limited to 50 skills'
    );
  });

  it('renders a skills.sh source form with an example and directory link', () => {
    const markup = renderSkillsTab([]);

    expect(markup).toContain('Add from skills.sh');
    expect(markup).toContain('anthropics/skills@frontend-design');
    expect(markup).toContain('href="https://skills.sh"');
    expect(markup).toContain('Browse skills.sh');
  });

  it('renders remote skills with their source and container setup status', () => {
    const markup = renderSkillsTab([
      skill({
        name: 'frontend-design',
        sourceType: 'skills-sh',
        sourceUrl: 'https://skills.sh/anthropics/skills/frontend-design',
        rawMarkdown: '',
        enabled: true,
      }),
    ]);

    expect(markup).toContain('Installed during container setup');
    expect(markup).not.toContain('0.0 KB');
    expect(markup).toContain('href="https://skills.sh/anthropics/skills/frontend-design"');
    expect(markup).toContain('skills.sh/anthropics/skills/frontend-design');
    expect(markup).toContain('aria-label="Disable skill frontend-design"');
  });

  it('hides add controls and instructions for read-only profiles', () => {
    const markup = renderSkillsTab([], true);

    expect(markup).toContain('No skills yet.');
    expect(markup).not.toContain('Add from skills.sh');
    expect(markup).not.toContain('Add skill manually');
    expect(markup).not.toContain('drop a skill folder');
    expect(markup).not.toContain('Drag and drop');
  });

  it('does not offer manual editing for remote skills', () => {
    const markup = renderSkillsTab([
      skill({
        name: 'frontend-design',
        sourceType: 'skills-sh',
        sourceUrl: 'https://skills.sh/anthropics/skills/frontend-design',
      }),
    ]);

    expect(markup).not.toContain('Edit skill frontend-design');
  });

  it('keeps one mutation hook per tab and preserves skill rows and file stats across parent rerenders', async () => {
    let statReads = 0;
    const files = new Proxy(
      { 'notes.txt': '12345' },
      {
        ownKeys(target) {
          statReads += 1;
          return Reflect.ownKeys(target);
        },
        get(target, property, receiver) {
          statReads += 1;
          return Reflect.get(target, property, receiver);
        },
      }
    );
    const trackedSkill = skill({
      id: 'skill-1',
      name: 'my-skill',
      rawMarkdown: 'body',
      files: files as unknown as ProfileSkill['files'],
    });
    const skills = [
      trackedSkill,
      skill({ id: 'skill-2', name: 'second-skill' }),
      skill({ id: 'skill-3', name: 'third-skill' }),
      skill({ id: 'skill-4', name: 'fourth-skill' }),
    ];
    const dom = installDom();
    try {
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(dom.container);
      const render = async (nextSkills: ProfileSkill[]) => {
        await act(async () => {
          root.render(
            createElement(SkillsTab, {
              profileId: 'profile-1',
              organizationId: undefined,
              skills: nextSkills,
              readOnly: true,
            })
          );
        });
      };

      await render(skills);
      const initialReads = statReads;
      expect(initialReads).toBeGreaterThan(0);
      expect(mockUseProfileMutations).toHaveBeenCalledTimes(1);

      await render([...skills]);
      expect(mockUseProfileMutations).toHaveBeenCalledTimes(2);
      expect(statReads).toBe(initialReads);
      expect(dom.container.textContent).toContain('my-skill');

      await act(async () => root.unmount());
    } finally {
      dom.cleanup();
    }
  });

  it('keeps manual editing and size for custom skills', () => {
    const markup = renderSkillsTab([
      skill({
        name: 'my-skill',
        rawMarkdown: 'x'.repeat(2048),
        sourceType: 'custom',
      }),
    ]);

    expect(markup).toContain('2.0 KB');
    expect(markup).toContain('aria-label="Edit skill my-skill"');
    expect(markup).not.toContain('Installed during container setup');
  });

  it('imports dropped ZIPs with bounded concurrency and one skills invalidation', async () => {
    const mounted = await mountSkillsTab({ organizationId: 'org-1' });
    const fileNames = ['one.zip', 'two.zip', 'three.zip', 'four.zip', 'five.zip', 'six.zip'];
    const decodes = new Map(fileNames.map(name => [name, deferred<ExtractedSkill>()]));
    const decodeStarted: string[] = [];
    const resolvedDecodes = new Set<string>();
    let activeDecodes = 0;
    let maxActiveDecodes = 0;
    mockExtractSkillZip.mockImplementation(file => {
      decodeStarted.push(file.name);
      activeDecodes += 1;
      maxActiveDecodes = Math.max(maxActiveDecodes, activeDecodes);
      const decode = decodes.get(file.name);
      if (!decode) throw new Error(`Unexpected file ${file.name}`);
      return decode.promise.finally(() => {
        activeDecodes -= 1;
      });
    });

    const payloads: SkillCreateInput[] = [];
    const pendingUploads: ControlledVoid[] = [];
    let activeUploads = 0;
    let maxActiveUploads = 0;
    mockCreateRawSkill.mockImplementation(payload => {
      payloads.push(payload);
      activeUploads += 1;
      maxActiveUploads = Math.max(maxActiveUploads, activeUploads);
      const upload = controllable();
      pendingUploads.push(upload);
      return upload.promise.finally(() => {
        activeUploads -= 1;
      });
    });

    await dropFiles(
      mounted,
      fileNames.map(name => zipFile(name))
    );
    await flush();

    expect(decodeStarted).toHaveLength(4);
    expect(maxActiveDecodes).toBe(4);
    expect(payloads).toHaveLength(0);
    expect(mounted.container.textContent).toContain('Importing skill');

    resolvedDecodes.add(fileNames[0]);
    decodes.get(fileNames[0])?.resolve(extractedSkill());
    await flush();

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual({
      profileId: 'profile-1',
      organizationId: 'org-1',
      name: 'alpha',
      description: 'Alpha description',
      rawMarkdown: '# Alpha\n',
      files: { 'notes.txt': 'alpha notes' },
    });

    for (let round = 0; round < 20; round += 1) {
      if (payloads.length === fileNames.length && pendingUploads.every(u => u.settled)) {
        break;
      }
      for (const name of fileNames) {
        if (!resolvedDecodes.has(name) && decodeStarted.includes(name)) {
          resolvedDecodes.add(name);
          const index = fileNames.indexOf(name);
          decodes.get(name)?.resolve(
            extractedSkill({
              rawMarkdown: `# Alpha ${index}\n`,
              totalBytes: index,
            })
          );
        }
      }
      await flush();
      for (const upload of pendingUploads) upload.resolve();
      await flush();
    }

    await waitForImportingToFinish(mounted);

    expect(maxActiveDecodes).toBeLessThanOrEqual(4);
    expect(maxActiveUploads).toBeLessThanOrEqual(4);
    expect(maxActiveUploads).toBeGreaterThan(1);
    expect(payloads).toHaveLength(6);
    expect(payloads.map(payload => payload.name)).toEqual([
      'alpha',
      'alpha-2',
      'alpha-3',
      'alpha-4',
      'alpha-5',
      'alpha-6',
    ]);
    expect(payloads.every(payload => payload.profileId === 'profile-1')).toBe(true);
    expect(payloads.every(payload => payload.organizationId === 'org-1')).toBe(true);
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(1);
    expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);
    expect(mockToast.success).toHaveBeenCalledTimes(6);
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(mounted.container.textContent).not.toContain('Importing skill');
  });

  it('assigns names in drop order when decodes settle out of order and reserves failed upload names', async () => {
    const mounted = await mountSkillsTab({
      skills: [skill({ id: 'existing', name: 'dup' })],
    });
    const fileNames = ['first.zip', 'second.zip', 'third.zip'];
    const decodes = new Map(fileNames.map(name => [name, deferred<ExtractedSkill>()]));
    mockExtractSkillZip.mockImplementation(file => {
      const decode = decodes.get(file.name);
      if (!decode) throw new Error(`Unexpected file ${file.name}`);
      return decode.promise;
    });
    const payloads: SkillCreateInput[] = [];
    mockCreateRawSkill.mockImplementation(async payload => {
      payloads.push(payload);
      if (payload.name === 'dup-3') throw new Error('upload failed');
    });

    await dropFiles(
      mounted,
      fileNames.map(name => zipFile(name))
    );
    await flush();

    decodes.get('third.zip')?.resolve(extractedSkill({ frontmatterName: 'dup' }));
    await flush();
    expect(payloads).toHaveLength(0);

    decodes.get('second.zip')?.resolve(extractedSkill({ frontmatterName: 'dup' }));
    await flush();
    expect(payloads).toHaveLength(0);

    decodes.get('first.zip')?.resolve(extractedSkill({ frontmatterName: 'dup' }));
    await waitForImportingToFinish(mounted);

    expect(payloads.map(payload => payload.name)).toEqual(['dup-2', 'dup-3', 'dup-4']);
    expect(mockToast.success).toHaveBeenCalledWith('Skill "dup-2" added');
    expect(mockToast.success).toHaveBeenCalledWith('Skill "dup-4" added');
    expect(mockToast.error).toHaveBeenCalledWith('second.zip: upload failed');
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(1);
    expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);

    mockExtractSkillZip.mockResolvedValue(extractedSkill({ frontmatterName: 'dup' }));
    await dropFiles(mounted, [zipFile('fourth.zip')]);
    await waitForImportingToFinish(mounted);

    expect(payloads.map(payload => payload.name)).toEqual(['dup-2', 'dup-3', 'dup-4', 'dup-5']);
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(2);
  });

  it('continues after mixed decode and upload failures and reports each file', async () => {
    const mounted = await mountSkillsTab({ organizationId: 'org-2' });
    const fileNames = ['bad.zip', 'good.zip', 'fail.zip', 'ok.zip'];
    mockExtractSkillZip.mockImplementation(async file => {
      if (file.name === 'bad.zip') throw new Error('bad archive');
      return extractedSkill({
        frontmatterName: file.name === 'good.zip' ? 'good-skill' : undefined,
      });
    });
    const payloads: SkillCreateInput[] = [];
    mockCreateRawSkill.mockImplementation(async payload => {
      payloads.push(payload);
      if (payload.name === 'fail') throw new Error('server down');
    });

    await dropFiles(
      mounted,
      fileNames.map(name => zipFile(name))
    );
    await waitForImportingToFinish(mounted);

    expect(mockExtractSkillZip).toHaveBeenCalledTimes(4);
    expect(payloads.map(payload => payload.name)).toEqual(['good-skill', 'fail', 'ok']);
    expect(payloads.every(payload => payload.organizationId === 'org-2')).toBe(true);
    expect(mockToast.success).toHaveBeenCalledWith('Skill "good-skill" added');
    expect(mockToast.success).toHaveBeenCalledWith('Skill "ok" added');
    expect(mockToast.error).toHaveBeenCalledWith('bad.zip: bad archive');
    expect(mockToast.error).toHaveBeenCalledWith('fail.zip: server down');
    expect(mockToast.error).toHaveBeenCalledTimes(2);
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(1);
    expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);
  });

  it('does not invalidate when every dropped file fails', async () => {
    const mounted = await mountSkillsTab();
    mockExtractSkillZip.mockRejectedValue(new Error('invalid zip'));

    await dropFiles(mounted, [zipFile('one.zip'), zipFile('two.zip')]);
    await waitForImportingToFinish(mounted);

    expect(mockExtractSkillZip).toHaveBeenCalledTimes(2);
    expect(mockCreateRawSkill).not.toHaveBeenCalled();
    expect(mockToast.error).toHaveBeenCalledWith('one.zip: invalid zip');
    expect(mockToast.error).toHaveBeenCalledWith('two.zip: invalid zip');
    expect(mockToast.error).toHaveBeenCalledTimes(2);
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockInvalidateProfile).not.toHaveBeenCalled();
    expect(mounted.container.textContent).not.toContain('Importing skill');
  });

  it('reports a clear error when the drop has no ZIP files', async () => {
    const mounted = await mountSkillsTab();

    await dropFiles(mounted, [zipFile('notes.txt'), zipFile('readme.md')]);
    await flush();

    expect(mockToast.error).toHaveBeenCalledTimes(1);
    expect(mockToast.error).toHaveBeenCalledWith('Drop a .zip of a skill folder');
    expect(mockExtractSkillZip).not.toHaveBeenCalled();
    expect(mockCreateRawSkill).not.toHaveBeenCalled();
    expect(mockInvalidateProfile).not.toHaveBeenCalled();
    expect(mounted.container.textContent).not.toContain('Importing skill');
  });

  it('keeps overlapping drops bounded, lossless, and uniquely named', async () => {
    const mounted = await mountSkillsTab({ organizationId: 'org-1' });
    const fileNames = ['a1.zip', 'a2.zip', 'a3.zip', 'b1.zip', 'b2.zip', 'b3.zip'];
    const decodes = new Map(fileNames.map(name => [name, deferred<ExtractedSkill>()]));
    const decodeStarted: string[] = [];
    let activeDecodes = 0;
    let maxActiveDecodes = 0;
    mockExtractSkillZip.mockImplementation(file => {
      decodeStarted.push(file.name);
      activeDecodes += 1;
      maxActiveDecodes = Math.max(maxActiveDecodes, activeDecodes);
      const decode = decodes.get(file.name);
      if (!decode) throw new Error(`Unexpected file ${file.name}`);
      return decode.promise.finally(() => {
        activeDecodes -= 1;
      });
    });
    const payloads: SkillCreateInput[] = [];
    mockCreateRawSkill.mockImplementation(async payload => {
      payloads.push(payload);
    });

    await dropFiles(mounted, [zipFile('a1.zip'), zipFile('a2.zip'), zipFile('a3.zip')]);
    await flush();
    expect(decodeStarted).toHaveLength(3);

    await dropFiles(mounted, [zipFile('b1.zip'), zipFile('b2.zip'), zipFile('b3.zip')]);
    await flush();
    expect(decodeStarted).toHaveLength(4);
    expect(maxActiveDecodes).toBeLessThanOrEqual(4);

    const resolvedDecodes = new Set<string>();
    for (let round = 0; round < 20; round += 1) {
      for (const name of fileNames) {
        if (decodeStarted.includes(name) && !resolvedDecodes.has(name)) {
          resolvedDecodes.add(name);
          decodes.get(name)?.resolve(extractedSkill({ frontmatterName: 'same' }));
        }
      }
      await flush();
      if (payloads.length === fileNames.length) break;
    }
    await waitForImportingToFinish(mounted);

    expect(maxActiveDecodes).toBeLessThanOrEqual(4);
    expect(payloads).toHaveLength(6);
    expect(payloads.map(payload => payload.name)).toEqual([
      'same',
      'same-2',
      'same-3',
      'same-4',
      'same-5',
      'same-6',
    ]);
    expect(payloads.every(payload => payload.profileId === 'profile-1')).toBe(true);
    expect(payloads.every(payload => payload.organizationId === 'org-1')).toBe(true);
    expect(mockToast.success).toHaveBeenCalledTimes(6);
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(2);
    expect(mockInvalidateProfile).toHaveBeenNthCalledWith(1, 'profile-1', ['skills']);
    expect(mockInvalidateProfile).toHaveBeenNthCalledWith(2, 'profile-1', ['skills']);
  });

  it('retains each queued drop profile and organization across rerenders', async () => {
    const mounted = await mountSkillsTab({ profileId: 'profile-1', organizationId: 'org-1' });
    const firstDecodes = new Map([
      ['one.zip', deferred<ExtractedSkill>()],
      ['two.zip', deferred<ExtractedSkill>()],
    ]);
    mockExtractSkillZip.mockImplementation(file => {
      const decode = firstDecodes.get(file.name);
      if (decode) return decode.promise;
      if (file.name === 'three.zip') {
        return Promise.resolve(extractedSkill({ frontmatterName: 'fresh' }));
      }
      throw new Error(`Unexpected file ${file.name}`);
    });
    const payloads: SkillCreateInput[] = [];
    mockCreateRawSkill.mockImplementation(async payload => {
      payloads.push(payload);
    });

    await dropFiles(mounted, [zipFile('one.zip'), zipFile('two.zip')]);
    await flush();

    await mounted.rerender({ profileId: 'profile-2', organizationId: 'org-2' });
    await dropFiles(mounted, [zipFile('three.zip')]);
    await flush();

    firstDecodes.get('one.zip')?.resolve(extractedSkill({ frontmatterName: 'first' }));
    firstDecodes.get('two.zip')?.resolve(extractedSkill({ frontmatterName: 'second' }));
    await waitForImportingToFinish(mounted);

    expect(payloads).toHaveLength(3);
    expect(payloads.map(payload => payload.name)).toEqual(['first', 'second', 'fresh']);
    expect(payloads.slice(0, 2).every(payload => payload.profileId === 'profile-1')).toBe(true);
    expect(payloads.slice(0, 2).every(payload => payload.organizationId === 'org-1')).toBe(true);
    expect(payloads[2]?.profileId).toBe('profile-2');
    expect(payloads[2]?.organizationId).toBe('org-2');
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(2);
    expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);
    expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-2', ['skills']);
  });

  it('does not report a successful upload as failed when the refresh fails', async () => {
    const mounted = await mountSkillsTab();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mockExtractSkillZip.mockResolvedValue(extractedSkill());
      mockInvalidateProfile.mockRejectedValue(new Error('refresh failed'));

      await dropFiles(mounted, [zipFile('one.zip')]);
      await waitForImportingToFinish(mounted);

      expect(mockCreateRawSkill).toHaveBeenCalledTimes(1);
      expect(mockToast.success).toHaveBeenCalledWith('Skill "alpha" added');
      expect(mockToast.error).not.toHaveBeenCalled();
      expect(mockInvalidateProfile).toHaveBeenCalledTimes(1);
      expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);
      expect(consoleError).toHaveBeenCalled();
      expect(mounted.container.textContent).not.toContain('Importing skill');
    } finally {
      consoleError.mockRestore();
    }
  });

  it('finishes invalidation after a successful import even if the tab unmounts', async () => {
    const mounted = await mountSkillsTab();
    const decode = deferred<ExtractedSkill>();
    mockExtractSkillZip.mockImplementation(() => decode.promise);
    const upload = controllable();
    mockCreateRawSkill.mockImplementation(() => upload.promise);
    const invalidation = controllable();
    mockInvalidateProfile.mockImplementation(() => invalidation.promise);

    await dropFiles(mounted, [zipFile('one.zip')]);
    await flush();
    decode.resolve(extractedSkill());
    await flush();
    expect(mockCreateRawSkill).toHaveBeenCalledTimes(1);

    mounted.unmount();
    upload.resolve();
    await flush();
    expect(mockInvalidateProfile).toHaveBeenCalledTimes(1);
    expect(mockInvalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);

    invalidation.resolve();
    await flush();
    expect(mockToast.success).toHaveBeenCalledWith('Skill "alpha" added');
    expect(mockToast.error).not.toHaveBeenCalled();
  });
});

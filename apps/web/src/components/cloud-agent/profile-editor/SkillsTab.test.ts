/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { beforeEach, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SkillsTabModule from './SkillsTab';
import type * as SkillArchiveModule from './skill-archive';
import type { ExtractedSkill } from './skill-archive';
import type { ProfileSkill } from '@/hooks/useCloudAgentProfiles';

let skillImportBatchDepth = 0;
const mockToast = { success: jest.fn(), error: jest.fn() };
const mockExtractSkillZip = jest.fn<(file: { name: string }) => Promise<ExtractedSkill>>();
const mockMutations = {
  createCustomSkill: { mutateAsync: jest.fn<(variables: { name: string }) => Promise<void>>() },
  createSkillsShSkill: { mutateAsync: jest.fn<() => Promise<void>>(), isPending: false },
  deleteSkill: { mutateAsync: jest.fn<() => Promise<void>>() },
  setSkillEnabled: { mutateAsync: jest.fn<() => Promise<void>>(), isPending: false },
  invalidateProfile: jest.fn<(profileId: string, keys: string[]) => Promise<void>>(),
  beginSkillImportBatch: jest.fn<() => () => void>(),
};
const mockUseProfileMutations = jest.fn(() => mockMutations);

jest.mock('sonner', () => ({ toast: mockToast }));
jest.mock('./skill-archive', () => {
  const actual = jest.requireActual('./skill-archive') as typeof SkillArchiveModule;
  return { ...actual, extractSkillZip: mockExtractSkillZip };
});
jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMutations: () => mockUseProfileMutations(),
}));

const { SkillsTab, SKILL_IMPORT_CONCURRENCY, skillsShSourceError, skillsShSubmitError } =
  require('./SkillsTab') as typeof SkillsTabModule;

Object.assign(globalThis, { React });

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown>;
    document: Document;
  };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromNext = createRequire(require.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const domWindow = window as unknown as {
    HTMLElement: typeof HTMLElement;
    HTMLInputElement: typeof HTMLInputElement;
    Element: typeof Element;
    Node: typeof Node;
    Event: typeof Event;
  };
  document.oninput = null;
  const replacements = {
    React,
    window,
    document,
    HTMLElement: domWindow.HTMLElement,
    HTMLInputElement: domWindow.HTMLInputElement,
    Element: domWindow.Element,
    Node: domWindow.Node,
    Event: domWindow.Event,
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

function extractedSkill(frontmatterName: string, description?: string): ExtractedSkill {
  return {
    rawMarkdown: `# ${frontmatterName}`,
    files: {},
    fileCount: 0,
    totalBytes: 16,
    frontmatterName,
    frontmatterDescription: description,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function flushAsync(times = 4) {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });
  }
}

async function mountSkillsTab(skills: ProfileSkill[], readOnly = false) {
  const dom = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.container);
  const render = async (nextSkills: ProfileSkill[], nextReadOnly = readOnly) => {
    await act(async () => {
      root.render(
        createElement(SkillsTab, {
          profileId: 'profile-1',
          organizationId: undefined,
          skills: nextSkills,
          readOnly: nextReadOnly,
        })
      );
    });
  };
  await render(skills, readOnly);
  return {
    container: dom.container as HTMLElement,
    render,
    drop: async (files: Array<{ name: string }>) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { files, items: files.map(() => ({ kind: 'file' })) },
      });
      const target = dom.container.firstElementChild;
      if (!target) throw new Error('SkillsTab root missing');
      await act(async () => {
        target.dispatchEvent(event);
      });
    },
    cleanup: async () => {
      await act(async () => root.unmount());
      dom.cleanup();
    },
  };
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

describe('SkillsTab', () => {
  beforeEach(() => {
    skillImportBatchDepth = 0;
    mockToast.success.mockReset();
    mockToast.error.mockReset();
    mockExtractSkillZip.mockReset();
    mockMutations.createCustomSkill.mutateAsync.mockReset();
    mockMutations.invalidateProfile.mockReset();
    mockMutations.beginSkillImportBatch.mockReset();
    mockMutations.createCustomSkill.mutateAsync.mockImplementation(async () => {
      if (skillImportBatchDepth === 0) {
        await mockMutations.invalidateProfile('profile-1', ['skills']);
      }
    });
    mockMutations.invalidateProfile.mockResolvedValue(undefined);
    mockMutations.beginSkillImportBatch.mockImplementation(() => {
      skillImportBatchDepth += 1;
      return () => {
        skillImportBatchDepth -= 1;
      };
    });
    mockUseProfileMutations.mockClear();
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

  it('bounds extraction and upload concurrency and overlaps them with bounded retained work', async () => {
    const files = ['a.zip', 'b.zip', 'c.zip', 'd.zip', 'e.zip'].map(name => ({ name }));
    const extractDeferreds = new Map<string, ReturnType<typeof deferred<ExtractedSkill>>>();
    let activeExtractions = 0;
    let maxExtractions = 0;
    let activeUploads = 0;
    let maxUploads = 0;
    let extractionOverlappedUpload = false;
    mockExtractSkillZip.mockImplementation((file: { name: string }) => {
      activeExtractions += 1;
      maxExtractions = Math.max(maxExtractions, activeExtractions);
      if (activeUploads > 0) extractionOverlappedUpload = true;
      const pending = deferred<ExtractedSkill>();
      extractDeferreds.set(file.name, pending);
      return pending.promise.finally(() => {
        activeExtractions -= 1;
      });
    });
    const uploadDeferreds: Array<ReturnType<typeof deferred<void>>> = [];
    mockMutations.createCustomSkill.mutateAsync.mockImplementation(() => {
      activeUploads += 1;
      maxUploads = Math.max(maxUploads, activeUploads);
      const pending = deferred<void>();
      uploadDeferreds.push(pending);
      return pending.promise.finally(() => {
        activeUploads -= 1;
      });
    });

    const tab = await mountSkillsTab([]);
    try {
      await tab.drop(files);
      expect(extractDeferreds.size).toBe(SKILL_IMPORT_CONCURRENCY);
      expect(maxExtractions).toBe(SKILL_IMPORT_CONCURRENCY);
      expect(activeUploads).toBe(0);

      for (const name of ['a.zip', 'b.zip', 'c.zip', 'd.zip']) {
        extractDeferreds.get(name)?.resolve(extractedSkill(name.replace(/\.zip$/, '')));
      }
      await flushAsync(6);
      expect(uploadDeferreds).toHaveLength(SKILL_IMPORT_CONCURRENCY);
      expect(maxUploads).toBe(SKILL_IMPORT_CONCURRENCY);
      expect(skillImportBatchDepth).toBe(1);
      expect(extractDeferreds.has('e.zip')).toBe(false);

      uploadDeferreds[0]?.resolve();
      await flushAsync(6);
      expect(extractDeferreds.has('e.zip')).toBe(true);
      expect(activeUploads).toBe(SKILL_IMPORT_CONCURRENCY - 1);
      expect(extractionOverlappedUpload).toBe(true);
      expect(maxExtractions).toBeLessThanOrEqual(SKILL_IMPORT_CONCURRENCY);
      expect(maxUploads).toBeLessThanOrEqual(SKILL_IMPORT_CONCURRENCY);

      extractDeferreds.get('e.zip')?.resolve(extractedSkill('e'));
      await flushAsync(6);
      for (const pending of uploadDeferreds) pending.resolve();
      await flushAsync(8);

      expect(mockToast.success).toHaveBeenCalledTimes(files.length);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledTimes(1);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);
      expect(skillImportBatchDepth).toBe(0);
      expect(tab.container.textContent).not.toContain('Importing skill');
    } finally {
      await tab.cleanup();
    }
  });

  it('assigns unique names in drop order when extraction completes out of order', async () => {
    const extractDeferreds = new Map<string, ReturnType<typeof deferred<ExtractedSkill>>>();
    mockExtractSkillZip.mockImplementation((file: { name: string }) => {
      const pending = deferred<ExtractedSkill>();
      extractDeferreds.set(file.name, pending);
      return pending.promise;
    });
    const createdNames: string[] = [];
    mockMutations.createCustomSkill.mutateAsync.mockImplementation(
      async (variables: { name: string }) => {
        createdNames.push(variables.name);
      }
    );

    const tab = await mountSkillsTab([skill({ id: 'skill-1', name: 'dup' })]);
    try {
      await tab.drop([{ name: 'a.zip' }, { name: 'b.zip' }, { name: 'c.zip' }]);
      extractDeferreds.get('b.zip')?.resolve(extractedSkill('dup'));
      extractDeferreds.get('c.zip')?.resolve(extractedSkill('dup'));
      await flushAsync(4);
      expect(createdNames).toEqual([]);

      extractDeferreds.get('a.zip')?.resolve(extractedSkill('dup'));
      await flushAsync(6);
      expect(createdNames).toEqual(['dup-2', 'dup-3', 'dup-4']);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledTimes(1);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledWith('profile-1', ['skills']);
      expect(skillImportBatchDepth).toBe(0);
    } finally {
      await tab.cleanup();
    }
  });

  it('reports each file independently and reserves names before uploads settle', async () => {
    mockExtractSkillZip.mockImplementation(async (file: { name: string }) => {
      if (file.name === 'b.zip') throw new Error('bad zip');
      return extractedSkill('dup');
    });
    const createdNames: string[] = [];
    const uploadBatchDepths: number[] = [];
    mockMutations.createCustomSkill.mutateAsync.mockImplementation(
      async (variables: { name: string }) => {
        createdNames.push(variables.name);
        uploadBatchDepths.push(skillImportBatchDepth);
        if (variables.name === 'dup') throw new Error('upload failed');
      }
    );

    const tab = await mountSkillsTab([]);
    try {
      await tab.drop([{ name: 'a.zip' }, { name: 'b.zip' }, { name: 'c.zip' }]);
      await flushAsync(8);

      expect(createdNames).toEqual(['dup', 'dup-2']);
      expect(uploadBatchDepths).toEqual([1, 1]);
      expect(mockToast.success).toHaveBeenCalledTimes(1);
      expect(mockToast.success).toHaveBeenCalledWith('Skill "dup-2" added');
      expect(mockToast.error).toHaveBeenCalledWith('a.zip: upload failed');
      expect(mockToast.error).toHaveBeenCalledWith('b.zip: bad zip');
      expect(mockMutations.invalidateProfile).toHaveBeenCalledTimes(1);
      expect(skillImportBatchDepth).toBe(0);
      expect(tab.container.textContent).not.toContain('Importing skill');
    } finally {
      await tab.cleanup();
    }
  });

  it('keeps importing active through the final refresh and does not turn refresh failures into upload failures', async () => {
    mockExtractSkillZip.mockResolvedValue(extractedSkill('fresh'));
    const refresh = deferred<void>();
    mockMutations.invalidateProfile.mockReturnValueOnce(refresh.promise);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const tab = await mountSkillsTab([]);
    try {
      await tab.drop([{ name: 'fresh.zip' }]);
      await flushAsync(4);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledTimes(1);
      expect(tab.container.textContent).toContain('Importing skill');
      expect(skillImportBatchDepth).toBe(1);

      refresh.resolve();
      await flushAsync(4);
      expect(tab.container.textContent).not.toContain('Importing skill');
      expect(skillImportBatchDepth).toBe(0);
      expect(mockToast.success).toHaveBeenCalledWith('Skill "fresh" added');
      expect(mockToast.error).not.toHaveBeenCalled();

      mockExtractSkillZip.mockResolvedValue(extractedSkill('later'));
      mockMutations.invalidateProfile.mockRejectedValueOnce(new Error('refresh failed'));
      await tab.render([]);
      await tab.drop([{ name: 'later.zip' }]);
      await flushAsync(4);

      expect(mockToast.success).toHaveBeenCalledWith('Skill "later" added');
      expect(mockToast.error).not.toHaveBeenCalled();
      expect(tab.container.textContent).not.toContain('Importing skill');
      expect(skillImportBatchDepth).toBe(0);
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      await tab.cleanup();
    }
  });

  it('prevents overlapping drops from using stale names and releases state afterward', async () => {
    const firstExtraction = deferred<ExtractedSkill>();
    mockExtractSkillZip.mockImplementation((file: { name: string }) =>
      file.name === 'a.zip' ? firstExtraction.promise : Promise.resolve(extractedSkill('dup'))
    );
    const createdNames: string[] = [];
    mockMutations.createCustomSkill.mutateAsync.mockImplementation(
      async (variables: { name: string }) => {
        createdNames.push(variables.name);
      }
    );

    const tab = await mountSkillsTab([]);
    try {
      await tab.drop([{ name: 'a.zip' }]);
      await tab.drop([{ name: 'b.zip' }]);
      await flushAsync(2);
      expect(mockExtractSkillZip).toHaveBeenCalledTimes(1);
      expect(mockMutations.beginSkillImportBatch).toHaveBeenCalledTimes(1);

      firstExtraction.resolve(extractedSkill('dup'));
      await flushAsync(6);
      expect(createdNames).toEqual(['dup']);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledTimes(1);
      expect(tab.container.textContent).not.toContain('Importing skill');

      await tab.render([skill({ id: 'skill-1', name: 'dup' })]);
      await tab.drop([{ name: 'c.zip' }]);
      await flushAsync(6);
      expect(createdNames).toEqual(['dup', 'dup-2']);
      expect(mockMutations.beginSkillImportBatch).toHaveBeenCalledTimes(2);
      expect(mockMutations.invalidateProfile).toHaveBeenCalledTimes(2);
    } finally {
      await tab.cleanup();
    }
  });

  it('ignores non-ZIP drops and read-only drops', async () => {
    const tab = await mountSkillsTab([]);
    try {
      await tab.drop([{ name: 'notes.txt' }]);
      await flushAsync(2);
      expect(mockToast.error).toHaveBeenCalledWith('Drop a .zip of a skill folder');
      expect(mockExtractSkillZip).not.toHaveBeenCalled();
      expect(mockMutations.beginSkillImportBatch).not.toHaveBeenCalled();
    } finally {
      await tab.cleanup();
    }

    const readOnlyTab = await mountSkillsTab([], true);
    try {
      await readOnlyTab.drop([{ name: 'a.zip' }]);
      await flushAsync(2);
      expect(mockExtractSkillZip).not.toHaveBeenCalled();
      expect(mockMutations.beginSkillImportBatch).not.toHaveBeenCalled();
    } finally {
      await readOnlyTab.cleanup();
    }
  });

  it('skips invalidation when every upload fails and releases importing', async () => {
    mockExtractSkillZip.mockResolvedValue(extractedSkill('broken'));
    mockMutations.createCustomSkill.mutateAsync.mockRejectedValue(new Error('boom'));

    const tab = await mountSkillsTab([]);
    try {
      await tab.drop([{ name: 'broken.zip' }]);
      await flushAsync(4);
      expect(mockToast.error).toHaveBeenCalledWith('broken.zip: boom');
      expect(mockMutations.invalidateProfile).not.toHaveBeenCalled();
      expect(tab.container.textContent).not.toContain('Importing skill');
      expect(skillImportBatchDepth).toBe(0);
    } finally {
      await tab.cleanup();
    }
  });
});

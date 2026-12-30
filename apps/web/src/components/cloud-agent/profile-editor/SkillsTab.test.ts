/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Register Jest mocks before loading the component. */
import { beforeEach, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SkillArchiveModule from './skill-archive';
import type * as SkillsTabModule from './SkillsTab';
import type { ProfileSkill } from '@/hooks/useCloudAgentProfiles';

const mockCreateCustomSkills = jest.fn<
  (input: { profileId: string; organizationId?: string; skills: unknown[] }) => Promise<{
    created: string[];
    failures: Array<{ name: string; message: string }>;
  }>
>();
const mockMutations = {
  createCustomSkill: { mutateAsync: jest.fn() },
  createCustomSkills: { mutateAsync: mockCreateCustomSkills },
  createSkillsShSkill: { mutateAsync: jest.fn(), isPending: false },
  deleteSkill: { mutateAsync: jest.fn() },
  setSkillEnabled: { mutateAsync: jest.fn(), isPending: false },
};
const mockUseProfileMutations = jest.fn(() => mockMutations);
const mockToast = { success: jest.fn(), error: jest.fn() };
const mockExtractSkillZip = jest.fn<
  (file: { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }) => Promise<{
    rawMarkdown: string;
    files: Record<string, string>;
    fileCount: number;
    totalBytes: number;
    frontmatterName?: string;
    frontmatterDescription?: string;
  }>
>();

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useProfileMutations: () => mockUseProfileMutations(),
}));

jest.mock('sonner', () => ({ toast: mockToast }));

jest.mock('./skill-archive', () => {
  const actual = jest.requireActual<typeof SkillArchiveModule>('./skill-archive');
  return {
    ...actual,
    extractSkillZip: (file: { name: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }) =>
      mockExtractSkillZip(file),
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
    mockUseProfileMutations.mockClear();
    mockMutations.createCustomSkill.mutateAsync.mockClear();
    mockCreateCustomSkills.mockClear();
    mockToast.success.mockClear();
    mockToast.error.mockClear();
    mockExtractSkillZip.mockReset();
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

  it('batches dropped skill archives and preserves extraction and server partial failures', async () => {
    mockExtractSkillZip.mockImplementation(async file => {
      if (file.name === 'broken.zip') throw new Error('Invalid archive');
      const slug = file.name.replace(/\.zip$/i, '');
      return {
        rawMarkdown: `---\nname: ${slug}\ndescription: ${slug} description\n---\n\n# ${slug}`,
        files: {},
        fileCount: 0,
        totalBytes: 0,
        frontmatterName: slug,
        frontmatterDescription: `${slug} description`,
      };
    });
    mockCreateCustomSkills.mockResolvedValue({
      created: ['alpha'],
      failures: [{ name: 'beta', message: 'A skill named beta already exists' }],
    });
    const dom = installDom();
    try {
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(dom.container);
      await act(async () => {
        root.render(
          createElement(SkillsTab, {
            profileId: 'profile-1',
            organizationId: undefined,
            skills: [],
            readOnly: false,
          })
        );
      });
      const target = dom.container.firstElementChild as HTMLElement;
      expect(target).not.toBeNull();
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          files: [{ name: 'alpha.zip' }, { name: 'broken.zip' }, { name: 'beta.zip' }],
          items: [],
        },
      });
      await act(async () => {
        target.dispatchEvent(event);
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      });

      expect(mockCreateCustomSkills).toHaveBeenCalledTimes(1);
      expect(mockMutations.createCustomSkill.mutateAsync).not.toHaveBeenCalled();
      const batchInput = mockCreateCustomSkills.mock.calls[0]?.[0] as {
        profileId: string;
        organizationId: string | undefined;
        skills: Array<Record<string, unknown>>;
      };
      expect(batchInput.profileId).toBe('profile-1');
      expect(batchInput.organizationId).toBeUndefined();
      expect(batchInput.skills.map(skill => skill.name)).toEqual(['alpha', 'beta']);
      expect(mockToast.success).toHaveBeenCalledWith('Skill "alpha" added');
      expect(mockToast.error).toHaveBeenCalledWith('broken.zip: Invalid archive');
      expect(mockToast.error).toHaveBeenCalledWith('beta.zip: A skill named beta already exists');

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
});

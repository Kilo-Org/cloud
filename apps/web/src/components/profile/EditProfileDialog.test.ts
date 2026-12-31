/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the component that imports it are required after the mock registers. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href }, children),
}));

const mockCropAndEncodeAvatar = jest.fn<(file: File) => Promise<string>>();
jest.mock('./avatar-crop', () => ({
  cropAndEncodeAvatar: (file: File) => mockCropAndEncodeAvatar(file),
}));

type MockMutationOptions = {
  _key?: string;
  onSuccess?: (data?: unknown) => void;
  onError?: (error?: unknown) => void;
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    user: {
      updateProfile: {
        mutationOptions: (opts?: MockMutationOptions) => ({ ...opts, _key: 'updateProfile' }),
      },
      uploadAvatar: {
        mutationOptions: (opts?: MockMutationOptions) => ({ ...opts, _key: 'uploadAvatar' }),
      },
      removeAvatar: {
        mutationOptions: (opts?: MockMutationOptions) => ({ ...opts, _key: 'removeAvatar' }),
      },
    },
  }),
}));

const mockUpdateProfileMutate = jest.fn();
const mockUploadAvatarMutate = jest.fn();
const mockRemoveAvatarMutate = jest.fn();
const mockOnProfileUpdated = jest.fn<(fields: unknown) => void>();
const mutationOptionsByKey: Record<string, MockMutationOptions | undefined> = {};
const mutationPendingByKey: Record<string, boolean> = {
  updateProfile: false,
  uploadAvatar: false,
  removeAvatar: false,
};
let lastDialogOnOpenChange: ((open: boolean) => void) | undefined;
let lastDialogContentFocusProps:
  | {
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;

jest.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MockMutationOptions) => {
    if (opts?._key) {
      mutationOptionsByKey[opts._key] = opts;
    }
    if (opts?._key === 'uploadAvatar') {
      return {
        mutate: mockUploadAvatarMutate,
        isPending: Boolean(mutationPendingByKey.uploadAvatar),
        error: null,
      };
    }
    if (opts?._key === 'removeAvatar') {
      return {
        mutate: mockRemoveAvatarMutate,
        isPending: Boolean(mutationPendingByKey.removeAvatar),
        error: null,
      };
    }
    return {
      mutate: mockUpdateProfileMutate,
      isPending: Boolean(mutationPendingByKey.updateProfile),
      error: null,
    };
  },
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({
    children,
    onOpenChange,
  }: {
    children: React.ReactNode;
    onOpenChange?: (open: boolean) => void;
  }) => {
    lastDialogOnOpenChange = onOpenChange;
    return children;
  },
  DialogContent: ({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: {
    children: React.ReactNode;
    onOpenAutoFocus?: () => void;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) => {
    lastDialogContentFocusProps = { onOpenAutoFocus, onCloseAutoFocus };
    return React.createElement('div', { role: 'dialog' }, children);
  },
  DialogHeader: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
  DialogTitle: ({ children }: { children: React.ReactNode }) =>
    React.createElement('h2', null, children),
  DialogFooter: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

jest.mock('@/components/ui/avatar', () => ({
  Avatar: ({ children, className }: { children: React.ReactNode; className?: string }) =>
    React.createElement('span', { className, 'data-testid': 'avatar' }, children),
  AvatarImage: ({ src, alt }: { src?: string; alt?: string }) =>
    React.createElement('img', { src, alt }),
  AvatarFallback: ({ children }: { children: React.ReactNode }) =>
    React.createElement('span', null, children),
}));

type EditProfileDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  displayName?: string | null;
  email?: string | null;
  imageUrl?: string | null;
  hasCustomAvatar?: boolean;
  linkedinUrl: string | null;
  githubUrl: string | null;
  githubLinkedViaOAuth: boolean;
  onProfileUpdated?: (fields: unknown) => void;
};

const { EditProfileDialog } = require('./EditProfileDialog') as {
  EditProfileDialog: (props: EditProfileDialogProps) => React.ReactNode;
};

const SAVE_LABEL = 'Save';

type LinkedomParseHtml = (html: string) => {
  window: typeof globalThis & {
    HTMLElement: typeof HTMLElement;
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
  document: Document;
};

function installDom(): {
  container: HTMLElement;
  setActiveElement: (element: Element) => void;
  cleanup: () => void;
} {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const previous = {
    React: (globalThis as { React?: unknown }).React,
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Text: globalThis.Text,
    Comment: globalThis.Comment,
    DocumentFragment: globalThis.DocumentFragment,
    Document: globalThis.Document,
    SVGElement: globalThis.SVGElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    navigator: globalThis.navigator,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  let activeElement: Element = document.body;
  const setActive = (element: Element) => {
    activeElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => activeElement,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActive(this);
    },
  });
  return {
    container: container as unknown as HTMLElement,
    setActiveElement: (element: Element) => {
      activeElement = element;
    },
    cleanup: () => Object.assign(globalThis, previous),
  };
}

describe('EditProfileDialog validation', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  beforeEach(() => {
    mockUpdateProfileMutate.mockClear();
    mockUploadAvatarMutate.mockClear();
    mockRemoveAvatarMutate.mockClear();
    mockOnProfileUpdated.mockClear();
    mockCropAndEncodeAvatar.mockReset();
    mockRefresh.mockClear();
    mutationPendingByKey.updateProfile = false;
    mutationPendingByKey.uploadAvatar = false;
    mutationPendingByKey.removeAvatar = false;
    lastDialogOnOpenChange = undefined;
    lastDialogContentFocusProps = undefined;
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function mountDialog(
    dom: { container: HTMLElement },
    options: {
      displayName?: string | null;
      email?: string | null;
      imageUrl?: string | null;
      hasCustomAvatar?: boolean;
      githubLinkedViaOAuth?: boolean;
      linkedinUrl?: string;
      githubUrl?: string;
    } = {}
  ) {
    const {
      displayName = 'Ada Lovelace',
      email = 'ada@example.com',
      imageUrl = null,
      hasCustomAvatar = false,
      githubLinkedViaOAuth = false,
      linkedinUrl = 'not-a-url',
      githubUrl = 'not-a-url',
    } = options;
    act(() => {
      root = createRoot(dom.container);
      root.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName,
          email,
          imageUrl,
          hasCustomAvatar,
          linkedinUrl,
          githubUrl,
          githubLinkedViaOAuth,
          onProfileUpdated: mockOnProfileUpdated,
        })
      );
    });
  }

  function pressSave(dom: { container: HTMLElement }) {
    const save = Array.from(dom.container.querySelectorAll('button')).find(
      button => button.textContent === SAVE_LABEL
    );
    if (!save) throw new Error('Save button missing');
    act(() => {
      save.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  it('links both invalid URL fields to their errors after Save', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom);

    for (const field of ['linkedin-url', 'github-url']) {
      const input = dom.container.querySelector(`#${field}`);
      expect(input?.getAttribute('aria-invalid')).toBe('false');
      expect(input?.hasAttribute('aria-describedby')).toBe(false);
      expect(dom.container.querySelector(`#${field}-error`)?.textContent).toBe('');
    }

    pressSave(dom);

    for (const field of ['linkedin-url', 'github-url']) {
      const input = dom.container.querySelector(`#${field}`);
      const errorId = `${field}-error`;
      expect(input?.getAttribute('aria-invalid')).toBe('true');
      expect(input?.getAttribute('aria-describedby')).toBe(errorId);
      const error = dom.container.querySelector(`#${errorId}`);
      expect(error?.getAttribute('role')).toBe('alert');
      expect(error?.textContent).toContain('http://');
    }
  });

  it('keeps the error region mounted and alerting across repeated Save', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom);

    pressSave(dom);
    const alertRegion = dom.container.querySelector('#linkedin-url-error');
    expect(alertRegion?.getAttribute('role')).toBe('alert');
    expect(alertRegion?.textContent).toContain('http://');

    pressSave(dom);
    const repeatedRegion = dom.container.querySelector('#linkedin-url-error');
    expect(repeatedRegion).toBe(alertRegion);
    expect(repeatedRegion?.getAttribute('role')).toBe('alert');
    expect(repeatedRegion?.textContent).toContain('http://');
  });

  it('resolves every label to an existing element', () => {
    for (const githubLinkedViaOAuth of [false, true]) {
      const dom = installDom();
      cleanup = dom.cleanup;
      mountDialog(dom, { githubLinkedViaOAuth });

      const labels = Array.from(dom.container.querySelectorAll('label[for]'));
      expect(labels.length).toBeGreaterThan(0);
      for (const label of labels) {
        const target = label.getAttribute('for');
        expect(target).not.toBeNull();
        expect(dom.container.querySelector(`#${target}`)).not.toBeNull();
      }
      if (githubLinkedViaOAuth) {
        expect(dom.container.querySelector('label[for="github-url"]')).toBeNull();
      }

      act(() => root?.unmount());
      root = undefined;
      cleanup?.();
      cleanup = undefined;
    }
  });

  it('sends one exact payload with both URLs when GitHub is not OAuth-linked', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, {
      linkedinUrl: 'https://linkedin.com/in/example',
      githubUrl: 'https://github.com/example',
    });

    pressSave(dom);

    expect(mockUpdateProfileMutate.mock.calls).toStrictEqual([
      [
        {
          linkedin_url: 'https://linkedin.com/in/example',
          github_url: 'https://github.com/example',
        },
      ],
    ]);
  });

  it('leaves github_url untouched for an OAuth-linked GitHub account', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, {
      githubLinkedViaOAuth: true,
      linkedinUrl: 'https://linkedin.com/in/example',
      githubUrl: 'https://github.com/example',
    });

    pressSave(dom);

    expect(mockUpdateProfileMutate.mock.calls).toStrictEqual([
      [
        {
          linkedin_url: 'https://linkedin.com/in/example',
          github_url: undefined,
        },
      ],
    ]);
  });

  it('drops the error association when the form resets', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom);
    pressSave(dom);

    const input = dom.container.querySelector('#linkedin-url');
    if (!input) throw new Error('LinkedIn input missing');
    expect(input.getAttribute('aria-describedby')).toBe('linkedin-url-error');

    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: false,
          onOpenChange: () => undefined,
          linkedinUrl: 'https://linkedin.com/in/example',
          githubUrl: 'https://github.com/example',
          githubLinkedViaOAuth: false,
        })
      );
    });
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          linkedinUrl: 'https://linkedin.com/in/example',
          githubUrl: 'https://github.com/example',
          githubLinkedViaOAuth: false,
        })
      );
    });

    for (const field of ['linkedin-url', 'github-url']) {
      const currentInput = dom.container.querySelector(`#${field}`);
      expect(currentInput?.getAttribute('aria-invalid')).toBe('false');
      expect(currentInput?.hasAttribute('aria-describedby')).toBe(false);
      const error = dom.container.querySelector(`#${field}-error`);
      expect(error?.textContent).toBe('');
      expect(error?.getAttribute('role')).toBeNull();
    }
  });

  it('does not render or describe a GitHub URL field when GitHub is OAuth-linked', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, { githubLinkedViaOAuth: true });

    expect(dom.container.querySelector('#github-url')).toBeNull();
    expect(dom.container.querySelector('#github-url-error')).toBeNull();

    pressSave(dom);

    expect(dom.container.querySelector('#linkedin-url')?.getAttribute('aria-describedby')).toBe(
      'linkedin-url-error'
    );
    expect(dom.container.querySelector('#github-url-error')).toBeNull();
    expect(dom.container.querySelectorAll('#github-url-error')).toHaveLength(0);

    const ids = Array.from(dom.container.querySelectorAll('[id]')).map(element => element.id);
    expect(ids).toEqual([...new Set(ids)]);
  });

  it('reports persisted profile fields to the parent without refreshing on save', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, {
      displayName: 'Ada Lovelace',
      linkedinUrl: 'https://linkedin.com/in/ada',
      githubUrl: 'https://github.com/ada',
    });

    pressSave(dom);
    expect(mockUpdateProfileMutate).toHaveBeenCalledTimes(1);

    act(() => {
      mutationOptionsByKey.updateProfile?.onSuccess?.({
        success: true,
        display_name: 'Grace Hopper',
        linkedin_url: 'https://linkedin.com/in/grace',
        github_url: null,
      });
    });

    expect(mockOnProfileUpdated).toHaveBeenCalledWith({
      display_name: 'Grace Hopper',
      linkedin_url: 'https://linkedin.com/in/grace',
      github_url: null,
    });
    expect(mockOnProfileUpdated).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('validates edited display names and sends display_name only when changed', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, {
      displayName: 'ddupeyron',
      linkedinUrl: 'https://linkedin.com/in/example',
      githubUrl: 'https://github.com/example',
    });

    const input = dom.container.querySelector('#display-name') as HTMLInputElement | null;
    if (!input) throw new Error('Display name input missing');

    const setInputValue = (value: string) => {
      const reactPropsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
      const reactProps = reactPropsKey
        ? ((input as unknown as Record<string, unknown>)[reactPropsKey] as
            | { onChange?: (event: { target: { value: string } }) => void }
            | undefined)
        : undefined;
      if (!reactProps?.onChange) throw new Error('React onChange handler missing on input');
      act(() => {
        input.value = value;
        reactProps.onChange?.({ target: { value } });
      });
    };

    setInputValue('denis@anaconda.com');
    pressSave(dom);
    expect(mockUpdateProfileMutate).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('display-name-error');
    expect(dom.container.querySelector('#display-name-error')?.textContent).toContain('@');

    setInputValue('  Denis Dupeyron  ');
    pressSave(dom);
    expect(mockUpdateProfileMutate.mock.calls).toStrictEqual([
      [
        {
          display_name: 'Denis Dupeyron',
          linkedin_url: 'https://linkedin.com/in/example',
          github_url: 'https://github.com/example',
        },
      ],
    ]);
  });

  it('uploads a cropped avatar and updates preview on success', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, { imageUrl: null, hasCustomAvatar: false });

    expect(
      Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Remove'
      )
    ).toBeUndefined();

    const fileInput = dom.container.querySelector(
      '#profile-avatar-input'
    ) as HTMLInputElement | null;
    if (!fileInput) throw new Error('Avatar file input missing');
    expect(fileInput.getAttribute('accept')).toBe('image/png,image/jpeg,image/webp');

    mockCropAndEncodeAvatar.mockResolvedValue('AAAA');

    const reactPropsKey = Object.keys(fileInput).find(key => key.startsWith('__reactProps$'));
    const reactProps = reactPropsKey
      ? ((fileInput as unknown as Record<string, unknown>)[reactPropsKey] as
          | { onChange?: (event: { target: { files: File[]; value: string } }) => Promise<void> }
          | undefined)
      : undefined;
    if (!reactProps?.onChange) throw new Error('React onChange handler missing on file input');

    const fakeFile = new File(['png-bytes'], 'avatar.png', { type: 'image/png' });
    await act(async () => {
      await reactProps.onChange?.({ target: { files: [fakeFile], value: 'avatar.png' } });
    });

    expect(mockCropAndEncodeAvatar).toHaveBeenCalledWith(fakeFile);
    expect(mockUploadAvatarMutate).toHaveBeenCalledWith({ data_base64: 'AAAA' });

    act(() => {
      mutationOptionsByKey.uploadAvatar?.onSuccess?.({
        image_url: 'https://app.kilo.ai/api/avatars/12345678-1234-4234-8234-123456789abc',
      });
    });

    const img = dom.container.querySelector('img');
    expect(img?.getAttribute('src')).toBe(
      'https://app.kilo.ai/api/avatars/12345678-1234-4234-8234-123456789abc'
    );
    expect(mockOnProfileUpdated).toHaveBeenCalledWith({
      image_url: 'https://app.kilo.ai/api/avatars/12345678-1234-4234-8234-123456789abc',
    });
    expect(mockOnProfileUpdated).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('shows an accessible alert when avatar processing fails', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, { imageUrl: null });

    const fileInput = dom.container.querySelector(
      '#profile-avatar-input'
    ) as HTMLInputElement | null;
    if (!fileInput) throw new Error('Avatar file input missing');

    mockCropAndEncodeAvatar.mockRejectedValue(new Error('Choose a PNG, JPEG, or WebP image.'));

    const reactPropsKey = Object.keys(fileInput).find(key => key.startsWith('__reactProps$'));
    const reactProps = reactPropsKey
      ? ((fileInput as unknown as Record<string, unknown>)[reactPropsKey] as
          | { onChange?: (event: { target: { files: File[]; value: string } }) => Promise<void> }
          | undefined)
      : undefined;
    if (!reactProps?.onChange) throw new Error('React onChange handler missing on file input');

    const badFile = new File(['<svg/>'], 'evil.svg', { type: 'image/svg+xml' });
    await act(async () => {
      await reactProps.onChange?.({ target: { files: [badFile], value: 'evil.svg' } });
    });

    expect(mockUploadAvatarMutate).not.toHaveBeenCalled();
    expect(fileInput.getAttribute('tabindex')).toBe('-1');
    expect(fileInput.getAttribute('aria-hidden')).toBe('true');
    expect(fileInput.getAttribute('aria-invalid')).toBe('true');
    expect(fileInput.getAttribute('aria-describedby')).toBe('profile-avatar-error');
    const uploadButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Upload photo')
    );
    expect(uploadButton?.getAttribute('aria-describedby')).toBe('profile-avatar-error');
    const errorEl = dom.container.querySelector('#profile-avatar-error');
    expect(errorEl?.getAttribute('role')).toBe('alert');
    expect(errorEl?.textContent).toContain('PNG, JPEG, or WebP');
  });

  it('preserves unsaved display name and URL edits across avatar upload/remove refreshes', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, {
      displayName: 'Ada Lovelace',
      imageUrl: 'https://lh3.googleusercontent.com/old-photo',
      hasCustomAvatar: false,
      linkedinUrl: 'https://linkedin.com/in/ada',
      githubUrl: 'https://github.com/ada',
    });

    const setFieldValue = (selector: string, value: string) => {
      const input = dom.container.querySelector(selector) as HTMLInputElement | null;
      if (!input) throw new Error(`Input ${selector} missing`);
      const reactPropsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
      const reactProps = reactPropsKey
        ? ((input as unknown as Record<string, unknown>)[reactPropsKey] as
            | { onChange?: (event: { target: { value: string } }) => void }
            | undefined)
        : undefined;
      if (!reactProps?.onChange) throw new Error(`React onChange missing on ${selector}`);
      act(() => {
        input.value = value;
        reactProps.onChange?.({ target: { value } });
      });
    };

    setFieldValue('#display-name', 'Grace Hopper');
    setFieldValue('#linkedin-url', 'https://linkedin.com/in/grace');
    setFieldValue('#github-url', 'https://github.com/grace');

    const newAvatarUrl = 'https://app.kilo.ai/api/avatars/12345678-1234-4234-8234-123456789abc';
    act(() => {
      mutationOptionsByKey.uploadAvatar?.onSuccess?.({ image_url: newAvatarUrl });
    });
    // Simulate router.refresh() passing updated server props while the dialog stays open.
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: newAvatarUrl,
          hasCustomAvatar: true,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });

    expect((dom.container.querySelector('#display-name') as HTMLInputElement | null)?.value).toBe(
      'Grace Hopper'
    );
    expect((dom.container.querySelector('#linkedin-url') as HTMLInputElement | null)?.value).toBe(
      'https://linkedin.com/in/grace'
    );
    expect((dom.container.querySelector('#github-url') as HTMLInputElement | null)?.value).toBe(
      'https://github.com/grace'
    );

    act(() => {
      mutationOptionsByKey.removeAvatar?.onSuccess?.({ image_url: null });
    });
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: '',
          hasCustomAvatar: false,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });

    expect((dom.container.querySelector('#display-name') as HTMLInputElement | null)?.value).toBe(
      'Grace Hopper'
    );
    expect((dom.container.querySelector('#linkedin-url') as HTMLInputElement | null)?.value).toBe(
      'https://linkedin.com/in/grace'
    );
    expect((dom.container.querySelector('#github-url') as HTMLInputElement | null)?.value).toBe(
      'https://github.com/grace'
    );
  });

  it('blocks closing the dialog while avatar or profile mutations are busy', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const onOpenChange = jest.fn();
    mutationPendingByKey.uploadAvatar = true;

    act(() => {
      root = createRoot(dom.container);
      root.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: null,
          hasCustomAvatar: false,
          linkedinUrl: null,
          githubUrl: null,
          githubLinkedViaOAuth: false,
        })
      );
    });

    act(() => {
      lastDialogOnOpenChange?.(false);
    });
    expect(onOpenChange).not.toHaveBeenCalled();

    mutationPendingByKey.uploadAvatar = false;
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: null,
          hasCustomAvatar: false,
          linkedinUrl: null,
          githubUrl: null,
          githubLinkedViaOAuth: false,
        })
      );
    });

    act(() => {
      lastDialogOnOpenChange?.(false);
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('does not trigger upload mutation if unmounted while encoding an avatar', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, { imageUrl: null });

    let resolveEncode: ((value: string) => void) | undefined;
    mockCropAndEncodeAvatar.mockReturnValue(
      new Promise<string>(resolve => {
        resolveEncode = resolve;
      })
    );

    const fileInput = dom.container.querySelector(
      '#profile-avatar-input'
    ) as HTMLInputElement | null;
    if (!fileInput) throw new Error('Avatar file input missing');
    const reactPropsKey = Object.keys(fileInput).find(key => key.startsWith('__reactProps$'));
    const reactProps = reactPropsKey
      ? ((fileInput as unknown as Record<string, unknown>)[reactPropsKey] as
          | { onChange?: (event: { target: { files: File[]; value: string } }) => Promise<void> }
          | undefined)
      : undefined;
    if (!reactProps?.onChange) throw new Error('React onChange handler missing on file input');

    const fakeFile = new File(['png-bytes'], 'avatar.png', { type: 'image/png' });
    let pendingChange: Promise<void> | undefined;
    act(() => {
      pendingChange = reactProps.onChange?.({ target: { files: [fakeFile], value: 'avatar.png' } });
    });

    act(() => {
      root?.unmount();
    });
    root = undefined;

    await act(async () => {
      resolveEncode?.('AAAA');
      await pendingChange;
    });

    expect(mockUploadAvatarMutate).not.toHaveBeenCalled();
  });

  it('removes an existing avatar and clears the preview', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom, {
      imageUrl: 'https://app.kilo.ai/api/avatars/12345678-1234-4234-8234-123456789abc',
      hasCustomAvatar: true,
    });

    const removeButton = Array.from(dom.container.querySelectorAll('button')).find(
      button => button.textContent?.trim() === 'Remove'
    );
    if (!removeButton) throw new Error('Remove button missing');

    act(() => {
      removeButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(mockRemoveAvatarMutate).toHaveBeenCalledTimes(1);

    act(() => {
      mutationOptionsByKey.removeAvatar?.onSuccess?.({ image_url: null });
    });

    expect(dom.container.querySelector('img')).toBeNull();
    expect(
      Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Remove'
      )
    ).toBeUndefined();
    expect(mockOnProfileUpdated).toHaveBeenCalledWith({ image_url: null });
    expect(mockOnProfileUpdated).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('syncs updated server imageUrl after close/reopen before router.refresh completes without clobbering text edits', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    const oldUrl = 'https://lh3.googleusercontent.com/old-photo';
    const newUrl = 'https://app.kilo.ai/api/avatars/12345678-1234-4234-8234-123456789abc';

    mountDialog(dom, {
      displayName: 'Ada Lovelace',
      imageUrl: oldUrl,
      hasCustomAvatar: false,
      linkedinUrl: 'https://linkedin.com/in/ada',
      githubUrl: 'https://github.com/ada',
    });

    // Simulate upload completing while isPending flips true -> false before router.refresh() arrives.
    mutationPendingByKey.uploadAvatar = true;
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: oldUrl,
          hasCustomAvatar: false,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });
    mutationPendingByKey.uploadAvatar = false;
    act(() => {
      mutationOptionsByKey.uploadAvatar?.onSuccess?.({ image_url: newUrl });
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: oldUrl,
          hasCustomAvatar: false,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });
    expect(dom.container.querySelector('img')?.getAttribute('src')).toBe(newUrl);

    // Close and immediately reopen before router.refresh() delivers the updated imageUrl prop.
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: false,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: oldUrl,
          hasCustomAvatar: false,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: oldUrl,
          hasCustomAvatar: false,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });
    expect(dom.container.querySelector('img')?.getAttribute('src')).toBe(oldUrl);

    // User begins typing a display name edit while the stale preview is shown.
    const input = dom.container.querySelector('#display-name') as HTMLInputElement | null;
    if (!input) throw new Error('Display name input missing');
    const reactPropsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
    const reactProps = reactPropsKey
      ? ((input as unknown as Record<string, unknown>)[reactPropsKey] as
          | { onChange?: (event: { target: { value: string } }) => void }
          | undefined)
      : undefined;
    if (!reactProps?.onChange) throw new Error('React onChange handler missing');
    act(() => {
      input.value = 'Grace Hopper';
      reactProps.onChange?.({ target: { value: 'Grace Hopper' } });
    });

    // router.refresh() finally delivers the new server imageUrl while the dialog is open.
    act(() => {
      root?.render(
        React.createElement(EditProfileDialog, {
          open: true,
          onOpenChange: () => undefined,
          displayName: 'Ada Lovelace',
          email: 'ada@example.com',
          imageUrl: newUrl,
          hasCustomAvatar: true,
          linkedinUrl: 'https://linkedin.com/in/ada',
          githubUrl: 'https://github.com/ada',
          githubLinkedViaOAuth: false,
        })
      );
    });

    expect(dom.container.querySelector('img')?.getAttribute('src')).toBe(newUrl);
    expect((dom.container.querySelector('#display-name') as HTMLInputElement | null)?.value).toBe(
      'Grace Hopper'
    );
  });

  it('restores focus to the connected opener and skips stale, detached, or body openers', () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    mountDialog(dom);

    const opener = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(opener, other);

    dom.setActiveElement(opener);
    act(() => lastDialogContentFocusProps?.onOpenAutoFocus?.());
    const restoreEvent = { preventDefault: jest.fn() };
    act(() => lastDialogContentFocusProps?.onCloseAutoFocus?.(restoreEvent));
    expect(restoreEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);

    dom.setActiveElement(other);
    const staleEvent = { preventDefault: jest.fn() };
    act(() => lastDialogContentFocusProps?.onCloseAutoFocus?.(staleEvent));
    expect(staleEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    dom.setActiveElement(opener);
    act(() => lastDialogContentFocusProps?.onOpenAutoFocus?.());
    opener.parentNode?.removeChild(opener);
    dom.setActiveElement(other);
    const detachedEvent = { preventDefault: jest.fn() };
    act(() => lastDialogContentFocusProps?.onCloseAutoFocus?.(detachedEvent));
    expect(detachedEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    dom.setActiveElement(document.body);
    act(() => lastDialogContentFocusProps?.onOpenAutoFocus?.());
    const bodyEvent = { preventDefault: jest.fn() };
    act(() => lastDialogContentFocusProps?.onCloseAutoFocus?.(bodyEvent));
    expect(bodyEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });
});

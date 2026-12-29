import React, { act } from 'react';
import { createRequire } from 'node:module';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import { CloudAgentSettingsButton } from './CloudAgentSettingsButton';

type LinkedomParseHtml = (html: string) => { window: typeof globalThis; document: Document };

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as { parseHTML: LinkedomParseHtml };
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body></body></html>'
);

Object.assign(globalThis, {
  React,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };

type DialogProps = {
  open?: boolean;
  initialSection?: string;
  organizationId?: string;
  onOpenChange?: (open: boolean) => void;
  onSectionChange?: (
    section: 'general' | 'profiles' | 'environments' | 'compute' | 'sidebar' | 'preferences'
  ) => void;
};

let mockSearchParams = new URLSearchParams();
let mockPathname = '/cloud';
let mockLocationHref = 'https://example.test/cloud';
let mockHistoryState: unknown = null;
const mockReplace = jest.fn();
const mockReplaceState = jest.fn((state: unknown, _unused: string, url: string) => {
  mockHistoryState = state;
  mockLocationHref = new URL(url, mockLocationHref).href;
});
const mockDialogProps: DialogProps[] = [];
const mockDynamicLoadCount = { value: 0 };

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
  usePathname: () => mockPathname,
  useRouter: () => ({ replace: mockReplace }),
}));

jest.mock('next/dynamic', () => {
  const react = jest.requireActual<typeof React>('react');
  type DynamicComponent = React.ComponentType<Record<string, unknown>>;
  return {
    __esModule: true,
    default: (loader: () => Promise<unknown>, options?: { loading?: React.ComponentType }) =>
      function MockDynamic(props: Record<string, unknown>) {
        const [Component, setComponent] = react.useState<DynamicComponent | null>(null);
        react.useEffect(() => {
          let cancelled = false;
          void Promise.resolve()
            .then(() => loader())
            .then(result => {
              if (cancelled) return;
              const resolved =
                typeof result === 'function'
                  ? (result as DynamicComponent)
                  : (result as { default?: DynamicComponent }).default;
              if (!resolved) return;
              mockDynamicLoadCount.value += 1;
              setComponent(() => resolved);
            });
          return () => {
            cancelled = true;
          };
        }, []);
        if (!Component) {
          const Loading = options?.loading;
          return Loading ? react.createElement(Loading) : null;
        }
        return react.createElement(Component, props);
      },
  };
});

jest.mock('lucide-react', () => ({ Settings: () => null }));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    'aria-label': ariaLabel,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    'aria-label'?: string;
  }) => React.createElement('button', { onClick, 'aria-label': ariaLabel }, children),
}));

jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children?: React.ReactNode }) => children,
  TooltipContent: ({ children }: { children?: React.ReactNode }) => children,
}));

jest.mock('./CloudAgentSettingsDialog', () => ({
  CloudAgentSettingsDialog: (props: DialogProps) => {
    mockDialogProps.push(props);
    return null;
  },
}));

function setSearchParams(search: string): void {
  mockSearchParams = new URLSearchParams(search);
}

function setLocation(pathWithQueryAndHash: string): void {
  mockLocationHref = `https://example.test${pathWithQueryAndHash}`;
}

function installWindowMock(): void {
  const windowMock = Object.create(domWindow) as typeof domWindow;
  Object.defineProperty(windowMock, 'document', {
    configurable: true,
    value: domDocument,
  });
  Object.defineProperty(windowMock, 'location', {
    configurable: true,
    value: {
      get href() {
        return mockLocationHref;
      },
    },
  });
  Object.defineProperty(windowMock, 'history', {
    configurable: true,
    value: {
      get state() {
        return mockHistoryState;
      },
      replaceState: mockReplaceState,
    },
  });
  Object.assign(globalThis, { window: windowMock });
}

describe('CloudAgentSettingsButton deep links', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    mockReplace.mockReset();
    mockReplaceState.mockClear();
    mockPathname = '/cloud';
    mockLocationHref = 'https://example.test/cloud';
    mockHistoryState = { navigation: 'state' };
    mockDynamicLoadCount.value = 0;
    mockDialogProps.length = 0;
    installWindowMock();
    container = domDocument.createElement('div');
    domDocument.body.appendChild(container);
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function settle(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  async function renderButton(organizationId?: string): Promise<DialogProps | undefined> {
    mockDialogProps.length = 0;
    await act(async () => {
      root.render(React.createElement(CloudAgentSettingsButton, { organizationId }));
    });
    await settle();
    return mockDialogProps.at(-1);
  }

  it.each([
    ['?settings', 'general'],
    ['?settings=', 'general'],
    ['?settings=general', 'general'],
    ['?settings=environments', 'environments'],
    ['?settings=sidebar', 'sidebar'],
    ['?settings=preferences', 'preferences'],
  ] as const)('opens %s on the %s section', async (search, section) => {
    setSearchParams(search);

    const props = await renderButton();

    expect(props?.open).toBe(true);
    expect(props?.initialSection).toBe(section);
    expect(mockDynamicLoadCount.value).toBe(1);
  });

  it('opens personal profiles for the personal profiles deep link', async () => {
    setSearchParams('?settings=profiles');

    const props = await renderButton();

    expect(props?.open).toBe(true);
    expect(props?.initialSection).toBe('profiles');
    expect(props?.organizationId).toBeUndefined();
  });

  it('opens profiles for a profiles deep link in organization scope', async () => {
    setSearchParams('?settings=profiles');

    const props = await renderButton('org-1');

    expect(props?.open).toBe(true);
    expect(props?.initialSection).toBe('profiles');
    expect(props?.organizationId).toBe('org-1');
  });

  it('keeps opening organization compute from the compute deep link', async () => {
    setSearchParams('?settings=compute');

    const props = await renderButton('org-1');

    expect(props?.open).toBe(true);
    expect(props?.initialSection).toBe('compute');
  });

  it('opens compute in personal scope', async () => {
    setSearchParams('?settings=compute');

    const props = await renderButton();

    expect(props?.open).toBe(true);
    expect(props?.initialSection).toBe('compute');
  });

  it('stays closed without a settings query and does not load the dialog', async () => {
    setSearchParams('');

    const props = await renderButton();

    expect(props).toBeUndefined();
    expect(mockDynamicLoadCount.value).toBe(0);
    expect(container.querySelector('button[aria-label="Cloud Agent settings"]')).not.toBeNull();
  });

  it('writes the active section to the URL without router navigation', async () => {
    setSearchParams('?settings=general');
    setLocation('/cloud?foo=bar&settings=general');
    const props = await renderButton();

    props?.onSectionChange?.('environments');

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=environments'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('preserves the hash when switching sections', async () => {
    setSearchParams('?settings=general');
    setLocation('/cloud?foo=bar&settings=general#profiles');
    const props = await renderButton();

    props?.onSectionChange?.('compute');

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=compute#profiles'
    );
  });

  it('accumulates rapid section switches from the current location', async () => {
    setSearchParams('?settings=general');
    setLocation('/cloud?foo=bar&settings=general');
    const props = await renderButton();

    props?.onSectionChange?.('environments');
    props?.onSectionChange?.('profiles');

    expect(mockReplaceState).toHaveBeenLastCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=profiles'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('clears the settings query when the dialog closes without router navigation', async () => {
    setSearchParams('?settings=general');
    setLocation('/cloud?settings=general');
    const props = await renderButton();

    props?.onOpenChange?.(false);

    expect(mockReplaceState).toHaveBeenCalledWith({ navigation: 'state' }, '', '/cloud');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('keeps other query params and hash when clearing settings on close', async () => {
    setSearchParams('?settings=environments&foo=bar');
    setLocation('/cloud?settings=environments&foo=bar#preferences');
    const props = await renderButton();

    props?.onOpenChange?.(false);

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar#preferences'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('updates all query params across interleaved switches and close', async () => {
    setSearchParams('?foo=bar&settings=general');
    setLocation('/cloud?foo=bar&settings=general');
    const props = await renderButton();

    props?.onSectionChange?.('environments');
    props?.onOpenChange?.(false);

    expect(mockReplaceState).toHaveBeenLastCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar'
    );
  });

  it('does not write history when closing without settings in the URL', async () => {
    setSearchParams('?settings=general');
    setLocation('/cloud?settings=general');
    const props = await renderButton();
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar');

    props?.onOpenChange?.(false);

    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('writes settings=general when the closed settings button is clicked', async () => {
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar#section');
    await renderButton();
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Cloud Agent settings"]'
    );
    if (!button) throw new Error('Cloud Agent settings button was not rendered');

    await act(async () => {
      button.click();
    });

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=general#section'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does not rewrite the URL when an open request arrives for an open dialog', async () => {
    setSearchParams('?settings=environments');
    setLocation('/cloud?settings=environments');
    const props = await renderButton();

    props?.onOpenChange?.(true);

    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('CloudAgentSettingsButton mounted navigation', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    mockReplace.mockReset();
    mockReplaceState.mockClear();
    mockPathname = '/cloud';
    mockLocationHref = 'https://example.test/cloud';
    mockHistoryState = { navigation: 'state' };
    mockDynamicLoadCount.value = 0;
    mockDialogProps.length = 0;
    installWindowMock();
    container = domDocument.createElement('div');
    domDocument.body.appendChild(container);
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function settle(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  async function renderMounted(organizationId?: string): Promise<DialogProps | undefined> {
    mockDialogProps.length = 0;
    await act(async () => {
      root.render(React.createElement(CloudAgentSettingsButton, { organizationId }));
    });
    await settle();
    return mockDialogProps.at(-1);
  }

  it('follows URL query changes after mount', async () => {
    setSearchParams('?foo=bar');
    expect(await renderMounted()).toBeUndefined();

    setSearchParams('?foo=bar&settings=environments');
    const opened = await renderMounted();
    expect(opened?.open).toBe(true);
    expect(opened?.initialSection).toBe('environments');

    setSearchParams('?foo=bar');
    expect(await renderMounted()).toBeUndefined();
    expect(mockDynamicLoadCount.value).toBe(1);
  });

  it('writes settings=general when the settings button opens the dialog', async () => {
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar#section');
    await renderMounted();
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Cloud Agent settings"]'
    );
    if (!button) throw new Error('Cloud Agent settings button was not rendered');

    await act(async () => {
      button.click();
    });

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=general#section'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

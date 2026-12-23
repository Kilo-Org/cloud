import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CloudAgentSettingsButton } from './CloudAgentSettingsButton';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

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

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
  usePathname: () => mockPathname,
  useRouter: () => ({ replace: mockReplace }),
}));

jest.mock('lucide-react', () => ({ Settings: () => null }));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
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

function renderButton(organizationId?: string): DialogProps {
  mockDialogProps.length = 0;
  renderToStaticMarkup(React.createElement(CloudAgentSettingsButton, { organizationId }));
  const props = mockDialogProps[0];
  if (!props) throw new Error('CloudAgentSettingsDialog was not rendered');
  return props;
}

function setSearchParams(search: string): void {
  mockSearchParams = new URLSearchParams(search);
}

function setLocation(pathWithQueryAndHash: string): void {
  mockLocationHref = `https://example.test${pathWithQueryAndHash}`;
}

function installWindowMock(): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      get location() {
        return {
          get href() {
            return mockLocationHref;
          },
        };
      },
      history: {
        get state() {
          return mockHistoryState;
        },
        replaceState: mockReplaceState,
      },
    },
  });
}

describe('CloudAgentSettingsButton deep links', () => {
  beforeEach(() => {
    mockReplace.mockReset();
    mockReplaceState.mockClear();
    mockPathname = '/cloud';
    mockLocationHref = 'https://example.test/cloud';
    mockHistoryState = { navigation: 'state' };
    installWindowMock();
  });

  it.each([
    ['?settings', 'general'],
    ['?settings=', 'general'],
    ['?settings=general', 'general'],
    ['?settings=environments', 'environments'],
    ['?settings=sidebar', 'sidebar'],
    ['?settings=preferences', 'preferences'],
  ] as const)('opens %s on the %s section', (search, section) => {
    setSearchParams(search);

    const props = renderButton();

    expect(props.open).toBe(true);
    expect(props.initialSection).toBe(section);
  });

  it('opens personal profiles for the personal profiles deep link', () => {
    setSearchParams('?settings=profiles');

    const props = renderButton();

    expect(props.open).toBe(true);
    expect(props.initialSection).toBe('profiles');
    expect(props.organizationId).toBeUndefined();
  });

  it('opens profiles for a profiles deep link in organization scope', () => {
    setSearchParams('?settings=profiles');

    const props = renderButton('org-1');

    expect(props.open).toBe(true);
    expect(props.initialSection).toBe('profiles');
    expect(props.organizationId).toBe('org-1');
  });

  it('keeps opening organization compute from the compute deep link', () => {
    setSearchParams('?settings=compute');

    const props = renderButton('org-1');

    expect(props.open).toBe(true);
    expect(props.initialSection).toBe('compute');
  });

  it('opens compute in personal scope', () => {
    setSearchParams('?settings=compute');

    const props = renderButton();

    expect(props.open).toBe(true);
    expect(props.initialSection).toBe('compute');
  });

  it('stays closed without a settings query', () => {
    setSearchParams('');

    const props = renderButton();

    expect(props.open).toBe(false);
    expect(props.initialSection).toBe('general');
  });

  it('writes the active section to the URL without router navigation', () => {
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar');
    const props = renderButton();

    props.onSectionChange?.('environments');

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=environments'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('preserves the hash when switching sections', () => {
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar#profiles');
    const props = renderButton();

    props.onSectionChange?.('compute');

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=compute#profiles'
    );
  });

  it('accumulates rapid section switches from the current location', () => {
    setSearchParams('');
    setLocation('/cloud?foo=bar');
    const props = renderButton();

    props.onSectionChange?.('environments');
    props.onSectionChange?.('profiles');

    expect(mockReplaceState).toHaveBeenLastCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar&settings=profiles'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('clears the settings query when the dialog closes without router navigation', () => {
    setSearchParams('?settings=general');
    setLocation('/cloud?settings=general');
    const props = renderButton();

    props.onOpenChange?.(false);

    expect(mockReplaceState).toHaveBeenCalledWith({ navigation: 'state' }, '', '/cloud');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('keeps other query params and hash when clearing settings on close', () => {
    setSearchParams('?settings=environments&foo=bar');
    setLocation('/cloud?settings=environments&foo=bar#preferences');
    const props = renderButton();

    props.onOpenChange?.(false);

    expect(mockReplaceState).toHaveBeenCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar#preferences'
    );
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('updates all query params across interleaved switches and close', () => {
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar');
    const props = renderButton();

    props.onSectionChange?.('environments');
    props.onOpenChange?.(false);

    expect(mockReplaceState).toHaveBeenLastCalledWith(
      { navigation: 'state' },
      '',
      '/cloud?foo=bar'
    );
  });

  it('does not write history when closing without settings in the URL', () => {
    setSearchParams('?foo=bar');
    setLocation('/cloud?foo=bar');
    const props = renderButton();

    props.onOpenChange?.(false);

    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does not rewrite the URL when the dialog opens', () => {
    setSearchParams('');
    setLocation('/cloud');
    const props = renderButton();

    props.onOpenChange?.(true);

    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

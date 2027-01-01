import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type { ModelDetailsDialog as ModelDetailsDialogComponent } from './ModelDetailsDialog';
import type { ProviderOffering } from './providersAndModels.types';

type DialogContentMockProps = {
  children?: ReactNode;
  onOpenAutoFocus?: (event: unknown) => void;
  onCloseAutoFocus?: (event: unknown) => void;
};

let mockDialogContentProps: DialogContentMockProps | null = null;

jest.mock('@/components/ui/dialog', () => {
  const renderChildren = ({ children }: { children: ReactNode }) => children;
  return {
    Dialog: renderChildren,
    DialogContent: (props: DialogContentMockProps) => {
      mockDialogContentProps = props;
      return props.children;
    },
    DialogDescription: 'p',
    DialogHeader: renderChildren,
    DialogTitle: 'h2',
  };
});

jest.mock('@/components/security-agent/MarkdownProse', () => ({
  MarkdownProse: () => null,
}));

jest.mock('./PolicyPills', () => ({
  OfferingPriceCells: () => null,
  OfferingSummary: () => null,
  RouteRequirements: () => null,
  DataPrivacyCells: () => null,
  DataPrivacyLegend: () => null,
  RegionalPricingLegend: () => null,
}));

jest.mock('./ProviderLogo', () => ({
  ProviderLogo: () => null,
}));

jest.mock('./InferenceRegionFlags', () => ({
  InferenceRegionFlags: () => null,
}));

let ModelDetailsDialog: typeof ModelDetailsDialogComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ModelDetailsDialog } = await import('./ModelDetailsDialog'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const pricing = { promptPrice: '1', completionPrice: '2' };

function makeOffering(providerSlug: string, providerDisplayName: string): ProviderOffering {
  return {
    ...pricing,
    providerSlug,
    providerDisplayName,
    openRouterRequired: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    inferenceRegions: [],
  };
}

type FakeFocusableElement = {
  isConnected: boolean;
  focus: jest.Mock;
};

function createCloseEvent() {
  const event = {
    defaultPrevented: false,
    preventDefault: jest.fn(),
  };
  event.preventDefault.mockImplementation(() => {
    event.defaultPrevented = true;
  });
  return event;
}

function withFocusEnvironment(run: (trigger: FakeFocusableElement) => void) {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const previousHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  class FakeHTMLElement implements FakeFocusableElement {
    isConnected = true;
    focus = jest.fn();
  }
  const trigger = new FakeHTMLElement();
  const documentStub = { activeElement: null as unknown };
  Object.defineProperty(globalThis, 'HTMLElement', {
    configurable: true,
    writable: true,
    value: FakeHTMLElement,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: documentStub,
  });
  try {
    documentStub.activeElement = trigger;
    run(trigger);
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (previousHTMLElement) Object.defineProperty(globalThis, 'HTMLElement', previousHTMLElement);
    else Reflect.deleteProperty(globalThis, 'HTMLElement');
  }
}

function renderDialog(
  onCloseAutoFocus?: React.ComponentProps<typeof ModelDetailsDialog>['onCloseAutoFocus']
) {
  return renderToStaticMarkup(
    <ModelDetailsDialog
      showGatewayAvailability={false}
      dataRegion={null}
      open={true}
      canEdit={false}
      infoModel={null}
      infoBaseModel={null}
      offerings={[]}
      allowedModelIds={new Set()}
      enabledProviderSlugs={new Set()}
      onToggleModelAllowed={() => {}}
      onToggleProviderEnabled={() => {}}
      onClose={() => {}}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}

describe('ModelDetailsDialog focus restoration', () => {
  it('restores focus to the invoking element when closed', () => {
    withFocusEnvironment(trigger => {
      renderDialog();
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(trigger.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('skips focusing when the invoking element is disconnected', () => {
    withFocusEnvironment(trigger => {
      renderDialog();
      mockDialogContentProps?.onOpenAutoFocus?.({});
      trigger.isConnected = false;
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(trigger.focus).not.toHaveBeenCalled();
    });
  });

  it('forwards a caller-provided onCloseAutoFocus handler', () => {
    withFocusEnvironment(trigger => {
      const onCloseAutoFocus = jest.fn();
      renderDialog(onCloseAutoFocus);
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(onCloseAutoFocus).toHaveBeenCalledWith(event);
      expect(trigger.focus).toHaveBeenCalledTimes(1);
    });
  });

  it('does not override focus when the caller prevents default', () => {
    withFocusEnvironment(trigger => {
      const onCloseAutoFocus = (event: { preventDefault: () => void }) => {
        event.preventDefault();
      };
      renderDialog(onCloseAutoFocus);
      mockDialogContentProps?.onOpenAutoFocus?.({});
      const event = createCloseEvent();

      mockDialogContentProps?.onCloseAutoFocus?.(event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(trigger.focus).not.toHaveBeenCalled();
    });
  });
});

describe('ModelDetailsDialog provider checkboxes', () => {
  it('gives each provider checkbox an accessible name identifying its provider', () => {
    const offerings = [
      makeOffering('openrouter', 'OpenRouter'),
      makeOffering('anthropic', 'Anthropic'),
    ];

    const markup = renderToStaticMarkup(
      <ModelDetailsDialog
        showGatewayAvailability={false}
        dataRegion={null}
        open={true}
        canEdit={true}
        infoModel={{
          modelId: 'vendor/model',
          modelName: 'Model',
          providerSlugs: offerings.map(offering => offering.providerSlug),
          preferredIndex: undefined,
        }}
        infoBaseModel={null}
        offerings={offerings}
        allowedModelIds={new Set()}
        enabledProviderSlugs={new Set()}
        onToggleModelAllowed={() => {}}
        onToggleProviderEnabled={() => {}}
        onClose={() => {}}
      />
    );
    const { document } = parseHTML(`<html><body>${markup}</body></html>`);

    const providerCheckboxes = Array.from(
      document.querySelectorAll('tbody input[type="checkbox"]')
    );
    expect(providerCheckboxes).toHaveLength(2);
    expect(providerCheckboxes.map(checkbox => checkbox.getAttribute('aria-label'))).toEqual([
      'OpenRouter enabled',
      'Anthropic enabled',
    ]);
  });
});

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/components/ui/alert-dialog', () => {
  const Stub = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);

  return {
    AlertDialog: Stub,
    AlertDialogAction: Stub,
    AlertDialogCancel: Stub,
    AlertDialogContent: Stub,
    AlertDialogDescription: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('p', null, children),
    AlertDialogFooter: Stub,
    AlertDialogHeader: Stub,
    AlertDialogTitle: Stub,
    AlertDialogTrigger: Stub,
  };
});

import { RequestDataDeletionCard } from './RequestDataDeletionCard';

const DOWNLOAD_INSTRUCTION =
  'Download your data export before requesting deletion. Once your data is deleted, any export download will no longer be available or recoverable.';
const DISABLED_WARNING =
  'Once your data is deleted, it will no longer be available or recoverable.';
const CATEGORY_INSTRUCTION = 'On the support form, choose the Account Deletion category.';
const SUPPORT_URL = '/support';

describe('RequestDataDeletionCard', () => {
  it('tells users to download their export when exports are enabled', () => {
    const html = renderToStaticMarkup(<RequestDataDeletionCard exportUIEnabled={true} />);

    expect(html).toContain(DOWNLOAD_INSTRUCTION);
    expect(html).not.toContain(DISABLED_WARNING);
    expect(html).toContain(CATEGORY_INSTRUCTION);
    expect(html).toContain(SUPPORT_URL);
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('omits the export download instruction when exports are disabled', () => {
    const html = renderToStaticMarkup(<RequestDataDeletionCard exportUIEnabled={false} />);

    expect(html).toContain(DISABLED_WARNING);
    expect(html).not.toContain(DOWNLOAD_INSTRUCTION);
    expect(html).not.toContain('data export');
    expect(html).not.toContain('export download');
    expect(html).toContain(CATEGORY_INSTRUCTION);
    expect(html).toContain(SUPPORT_URL);
  });

  it('defaults to hiding the export download instruction when the prop is omitted', () => {
    const html = renderToStaticMarkup(<RequestDataDeletionCard />);

    expect(html).toContain(DISABLED_WARNING);
    expect(html).not.toContain(DOWNLOAD_INSTRUCTION);
    expect(html).not.toContain('data export');
    expect(html).not.toContain('export download');
    expect(html).toContain(CATEGORY_INSTRUCTION);
    expect(html).toContain(SUPPORT_URL);
  });
});

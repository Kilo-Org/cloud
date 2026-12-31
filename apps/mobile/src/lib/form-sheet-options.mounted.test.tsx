import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { expect, it } from 'vitest';

import { useStableFormSheetScreenOptions } from './form-sheet-options';

type Options = {
  presentation: 'formSheet';
  sheetAllowedDetents: [number, number];
  sheetInitialDetentIndex: 'last';
};

function Probe({
  options,
  onOptions,
}: {
  options: Options;
  onOptions: (options: Options) => void;
}) {
  onOptions(useStableFormSheetScreenOptions(options));
  return null;
}

it('keeps equal options referentially stable and refreshes changed ones', () => {
  const seen: Options[] = [];
  const first: Options = {
    presentation: 'formSheet',
    sheetAllowedDetents: [0.5, 0.94],
    sheetInitialDetentIndex: 'last',
  };
  const mounted: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    mounted.current = TestRenderer.create(
      createElement(Probe, {
        options: first,
        onOptions: options => {
          seen.push(options);
        },
      })
    );
  });
  const renderer = mounted.current;
  if (!renderer) {
    throw new Error('renderer did not mount');
  }
  expect(seen.at(-1)).toBe(first);

  act(() => {
    renderer.update(
      createElement(Probe, {
        options: { ...first, sheetAllowedDetents: [0.5, 0.94] },
        onOptions: options => {
          seen.push(options);
        },
      })
    );
  });
  expect(seen.at(-1)).toBe(first);

  const changed: Options = { ...first, sheetAllowedDetents: [0.5, 0.8] };
  act(() => {
    renderer.update(
      createElement(Probe, {
        options: changed,
        onOptions: options => {
          seen.push(options);
        },
      })
    );
  });
  expect(seen.at(-1)).toBe(changed);

  act(() => {
    renderer.unmount();
  });
});

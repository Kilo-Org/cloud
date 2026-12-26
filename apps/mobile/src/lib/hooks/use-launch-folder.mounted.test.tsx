import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it } from 'vitest';

import { useLaunchFolder } from './use-launch-folder';

function Harness({
  connectionId,
  onRender,
}: {
  connectionId: string | undefined;
  onRender: (
    connectionId: string | undefined,
    api: readonly [string, (next: string) => void]
  ) => void;
}) {
  const api = useLaunchFolder(connectionId);
  onRender(connectionId, api);
  return null;
}

function mount(connectionId: string | undefined): {
  latest: () => readonly [string, (next: string) => void];
  renders: () => { connectionId: string | undefined; folderPath: string }[];
  rerender: (next: string | undefined) => void;
  unmount: () => void;
} {
  let current: readonly [string, (next: string) => void] | undefined = undefined;
  const observations: { connectionId: string | undefined; folderPath: string }[] = [];
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  const onRender = (
    renderedConnectionId: string | undefined,
    api: readonly [string, (next: string) => void]
  ) => {
    current = api;
    observations.push({ connectionId: renderedConnectionId, folderPath: api[0] });
  };
  act(() => {
    renderer = TestRenderer.create(
      createElement(Harness, {
        connectionId,
        onRender,
      })
    );
  });
  return {
    latest: () => {
      if (!current) {
        throw new Error('hook has not rendered yet');
      }
      return current;
    },
    renders: () => observations,
    rerender: next => {
      act(() => {
        renderer?.update(
          createElement(Harness, {
            connectionId: next,
            onRender,
          })
        );
      });
    },
    unmount: () => {
      act(() => {
        renderer?.unmount();
      });
    },
  };
}

describe('useLaunchFolder', () => {
  it('starts at the launch directory (empty path)', () => {
    const { latest, unmount } = mount('conn-1');
    expect(latest()[0]).toBe('');
    unmount();
  });

  it('keeps a confirmed folder while the connection is unchanged', () => {
    const { latest, unmount } = mount('conn-1');
    act(() => {
      latest()[1]('src/app');
    });
    expect(latest()[0]).toBe('src/app');
    unmount();
  });

  it('resets synchronously on connection change and after switching back', () => {
    const { latest, renders, rerender, unmount } = mount('conn-1');
    act(() => {
      latest()[1]('src/app');
    });
    expect(latest()[0]).toBe('src/app');

    const beforeSwitch = renders().length;
    rerender('conn-2');
    expect(latest()[0]).toBe('');
    const switched = renders().slice(beforeSwitch);
    expect(switched.length).toBeGreaterThan(0);
    expect(switched.every(render => render.connectionId === 'conn-2')).toBe(true);
    expect(switched.every(render => render.folderPath === '')).toBe(true);

    const beforeSwitchBack = renders().length;
    rerender('conn-1');
    expect(latest()[0]).toBe('');
    const switchedBack = renders().slice(beforeSwitchBack);
    expect(switchedBack.length).toBeGreaterThan(0);
    expect(switchedBack.every(render => render.connectionId === 'conn-1')).toBe(true);
    expect(switchedBack.every(render => render.folderPath === '')).toBe(true);
    unmount();
  });
});

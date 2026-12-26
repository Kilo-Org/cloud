import { act, createElement } from 'react';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '@/test/render-with-providers';

import {
  createHarness,
  platform,
  viewMeasurements,
} from './centered-state-surface.mounted.test-helpers';

import { StateSurface, useStateSurface } from './centered-state-surface';

/**
 * One native `measureInWindow` pass per attach.
 *
 * The hook used to measure from both the ref callback and the mount layout
 * effect, so one attach spent two native layout measurements and the first was
 * superseded by the second on the next frame.
 */

describe('surface measurement ownership', () => {
  it('spends one native measurement per surface attach', async () => {
    const probe: { geometry: ReturnType<typeof useStateSurface> } = { geometry: null };
    function Probe() {
      probe.geometry = useStateSurface();
      return null;
    }
    const mounted = await renderWithProviders(
      createElement(StateSurface, null, createElement(Probe))
    );
    expect(viewMeasurements.pending).toHaveLength(1);
    const pending = viewMeasurements.pending.splice(0);
    act(() => {
      for (const onMeasure of pending) {
        onMeasure(0, 0, 400, 800);
      }
    });
    expect(probe.geometry?.frame).toEqual({ top: 0, bottom: 800 });
    mounted.unmount();
  });

  it('re-measures a sheet toggle without re-attaching the ref', async () => {
    platform.OS = 'android';
    const harness = createHarness({ presentation: 'modal' });
    const mounted = await harness.mount();
    const installed = harness.props()?.ref;
    expect(harness.measurements).toHaveLength(1);
    await harness.settle();
    expect(harness.geometry()?.frame).toEqual({ top: 0, bottom: 800 });
    await harness.update({ presentation: 'card' });
    expect(harness.props()?.ref).toBe(installed);
    expect(harness.measurements).toHaveLength(1);
    await harness.settle(100, 500);
    expect(harness.geometry()?.frame).toEqual({ top: 100, bottom: 600 });
    mounted.unmount();
  });
});

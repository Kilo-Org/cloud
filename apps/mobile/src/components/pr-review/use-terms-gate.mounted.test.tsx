// Mounted coverage for the shared pre-submit Terms gate hook: cancellation
// abandons the admitted attempt and clears awaitingGate, stale results leave a
// newer attempt's gate slot alone, and dismissed/outdated outcomes stop the
// write with the right feedback.

import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { type SurfaceAttempt, type SurfaceFeedback } from '@/lib/surface-feedback';
import { type PrInlineFailure } from '@/lib/pr-review/inline-failure';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';

import { useTermsGate } from './use-terms-gate';

const { gate } = vi.hoisted(() => ({
  gate: { ensureTermsAcceptedOutcome: vi.fn<() => Promise<{ kind: string }>>() },
}));

vi.mock('@/components/pr-review/discussion/reply-input', () => ({
  ensureTermsAcceptedOutcome: gate.ensureTermsAcceptedOutcome,
}));

type ProbeProps = {
  awaitingGate: boolean;
  dismissalLocked: boolean;
  feedback: SurfaceFeedback<PrInlineFailure>;
  cancelGate: () => void;
  startGate: () => Promise<boolean> | null;
  startRawGate: (attempt: SurfaceAttempt<PrInlineFailure>) => Promise<boolean>;
  startWrite: () => void;
};

function Harness() {
  const { feedback, begin } = useSurfaceFeedback<PrInlineFailure>();
  const { awaitingGate, cancelGate, runGate } = useTermsGate('u1');
  const isSubmitting = feedback.status === 'pending';
  const dismissalLocked = isSubmitting && !awaitingGate;
  return createElement('Probe', {
    awaitingGate,
    dismissalLocked,
    feedback,
    cancelGate,
    startGate: () => {
      const attempt = begin();
      if (attempt === null) {
        return null;
      }
      return runGate(attempt);
    },
    startRawGate: attempt => runGate(attempt),
    startWrite: () => {
      begin();
    },
  } satisfies ProbeProps);
}

const mounted: ReactTestRenderer[] = [];

function unmountAll(): void {
  for (const renderer of mounted.splice(0)) {
    renderer.unmount();
  }
}

function mount(): ReactTestRenderer {
  const created: ReactTestRenderer[] = [];
  act(() => {
    created.push(TestRenderer.create(createElement(Harness)));
  });
  const [renderer] = created;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

function probe(renderer: ReactTestRenderer): ProbeProps {
  const [probeNode] = renderer.root.findAll(candidate => String(candidate.type) === 'Probe');
  if (!probeNode) {
    throw new Error('probe was not rendered');
  }
  return probeNode.props as ProbeProps;
}

beforeEach(() => {
  gate.ensureTermsAcceptedOutcome.mockReset();
});

afterEach(() => {
  unmountAll();
});

describe('useTermsGate', () => {
  it('cancels a pending gate and locks dismissal for a later pending write', async () => {
    const pending = Promise.withResolvers<{ kind: string }>();
    gate.ensureTermsAcceptedOutcome.mockReturnValueOnce(pending.promise);
    const renderer = mount();

    let first: Promise<boolean> | null = null;
    act(() => {
      first = probe(renderer).startGate();
    });
    expect(probe(renderer).awaitingGate).toBe(true);
    expect(probe(renderer).dismissalLocked).toBe(false);

    act(() => {
      probe(renderer).cancelGate();
    });
    expect(probe(renderer).awaitingGate).toBe(false);
    expect(probe(renderer).feedback.status).toBe('idle');

    // A later attempt admitted for the actual write must lock dismissal; a
    // stale awaitingGate left by cancel would keep the write unlocked.
    act(() => {
      probe(renderer).startWrite();
    });
    expect(probe(renderer).feedback.status).toBe('pending');
    expect(probe(renderer).dismissalLocked).toBe(true);

    await act(async () => {
      pending.resolve({ kind: 'accepted' });
      expect(await first).toBe(false);
    });
    // The cancelled gate's result left the newer pending attempt untouched.
    expect(probe(renderer).awaitingGate).toBe(false);
    expect(probe(renderer).dismissalLocked).toBe(true);
  });

  it('leaves the newer attempt’s gate slot alone when an abandoned gate resolves', async () => {
    const abandoned = Promise.withResolvers<{ kind: string }>();
    const newer = Promise.withResolvers<{ kind: string }>();
    gate.ensureTermsAcceptedOutcome
      .mockReturnValueOnce(abandoned.promise)
      .mockReturnValueOnce(newer.promise);
    const renderer = mount();

    let first: Promise<boolean> | null = null;
    let second: Promise<boolean> | null = null;
    act(() => {
      first = probe(renderer).startGate();
    });
    act(() => {
      probe(renderer).cancelGate();
    });
    act(() => {
      second = probe(renderer).startGate();
    });

    await act(async () => {
      abandoned.resolve({ kind: 'accepted' });
      expect(await first).toBe(false);
    });
    // The abandoned result must not clear the successor's gate state.
    expect(probe(renderer).awaitingGate).toBe(true);
    expect(probe(renderer).dismissalLocked).toBe(false);

    await act(async () => {
      newer.resolve({ kind: 'accepted' });
      expect(await second).toBe(true);
    });
    expect(probe(renderer).awaitingGate).toBe(false);
    expect(probe(renderer).dismissalLocked).toBe(true);
  });

  it('reports an outdated Terms outcome as a bad request and stops the write', async () => {
    gate.ensureTermsAcceptedOutcome.mockResolvedValueOnce({ kind: 'outdated' });
    const renderer = mount();

    let result: Promise<boolean> | null = null;
    await act(async () => {
      result = probe(renderer).startGate();
      expect(await result).toBe(false);
    });
    const { feedback } = probe(renderer);
    expect(feedback.status).toBe('failed');
    if (feedback.status === 'failed' && feedback.failure.kind === 'bad-request') {
      expect(feedback.failure.message).toBe(i18n.t('prReview.discussion.termsOutdatedCopy'));
    } else {
      throw new Error('expected a bad-request failure');
    }
    expect(probe(renderer).awaitingGate).toBe(false);
  });

  it('abandons an in-flight gate attempt when the surface unmounts', async () => {
    const pending = Promise.withResolvers<{ kind: string }>();
    gate.ensureTermsAcceptedOutcome.mockReturnValueOnce(pending.promise);
    let live = true;
    const abandon = vi.fn(() => {
      live = false;
      return true;
    });
    const attempt: SurfaceAttempt<PrInlineFailure> = {
      succeed: vi.fn(() => true),
      fail: vi.fn(() => true),
      abandon,
      owns: () => live,
    };
    const renderer = mount();

    let result = Promise.resolve(false);
    act(() => {
      result = probe(renderer).startRawGate(attempt);
    });
    act(() => {
      renderer.unmount();
    });
    mounted.splice(mounted.indexOf(renderer), 1);
    expect(abandon).toHaveBeenCalledTimes(1);

    pending.resolve({ kind: 'accepted' });
    expect(await result).toBe(false);
  });

  it('abandons the attempt without feedback when the Terms gate is dismissed', async () => {
    gate.ensureTermsAcceptedOutcome.mockResolvedValueOnce({ kind: 'dismissed' });
    const renderer = mount();

    let result: Promise<boolean> | null = null;
    await act(async () => {
      result = probe(renderer).startGate();
      expect(await result).toBe(false);
    });
    expect(probe(renderer).feedback.status).toBe('idle');
    expect(probe(renderer).awaitingGate).toBe(false);
  });
});

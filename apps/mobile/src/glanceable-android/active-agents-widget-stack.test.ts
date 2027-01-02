import { describe, expect, it, vi } from 'vitest';

import { type Block, fitRows, stack } from './active-agents-widget-stack';

vi.mock('react-native-android-widget', () => ({
  FlexWidget: () => null,
  ImageWidget: () => null,
  OverlapWidget: () => null,
  TextWidget: () => null,
}));

describe('stack', () => {
  it('measures slack without invoking draw callbacks', () => {
    let draws = 0;
    const blocks: Block<string>[] = [
      { top: 10, bottom: 30 },
      {
        top: 40,
        bottom: 60,
        shrink: 10,
        draw: () => {
          draws += 1;
          return ['a'];
        },
      },
      {
        top: 70,
        bottom: 100,
        height: 20,
        shrink: 30,
        draw: () => {
          draws += 1;
          return ['b'];
        },
      },
    ];
    const laid = stack({
      blocks,
      design: { top: 0, bottom: 110 },
      edges: { top: 0, bottom: 120 },
      tailShrink: 15,
    });

    // natural = (10 + 20) + (10 + 20) + tail (110 - 100) = 70
    expect(laid.slack).toBe(50);
    expect(draws).toBe(0);
  });

  it('spreads positive slack evenly across the present gaps and tail', () => {
    const blocks: Block<string>[] = [
      { top: 10, bottom: 30 },
      { top: 40, bottom: 60, draw: dy => [`a:${dy}`] },
      { top: 70, bottom: 100, height: 20, draw: dy => [`b1:${dy}`, `b2:${dy}`] },
    ];
    const laid = stack({
      blocks,
      design: { top: 0, bottom: 110 },
      edges: { top: 0, bottom: 120 },
      tailShrink: 15,
    });

    expect(laid.slack).toBe(50);
    // 50 free height over 3 gaps: each gap grows by 50/3.
    const delta = 50 / 3;
    const bDelta = 10 + delta + 20 + 10 + delta - 70;
    expect(laid.draw()).toEqual([`a:${10 + delta - 40}`, `b1:${bDelta}`, `b2:${bDelta}`]);
  });

  it('takes a shortfall proportionally from shrinkable blocks', () => {
    const drawOffsetsA: number[] = [];
    const drawOffsetsB: number[] = [];
    const laid = stack({
      blocks: [
        {
          top: 40,
          bottom: 60,
          shrink: 10,
          draw: dy => {
            drawOffsetsA.push(dy);
            return ['a'];
          },
        },
        {
          top: 70,
          bottom: 100,
          height: 20,
          shrink: 30,
          draw: dy => {
            drawOffsetsB.push(dy);
            return ['b'];
          },
        },
      ],
      design: { top: 0, bottom: 110 },
      edges: { top: 0, bottom: 60 },
      tailShrink: 15,
    });

    // natural = 40 + 20 + 10 + 20 + 10 = 100, slack = 60 - 100 = -40, shrinkable = 55.
    expect(laid.slack).toBe(-40);
    void laid.draw();
    expect(drawOffsetsA).toHaveLength(1);
    expect(drawOffsetsB).toHaveLength(1);
    const deltaA = (-40 * 10) / 55;
    expect(drawOffsetsA[0]).toBeCloseTo(deltaA);
    expect(drawOffsetsB[0]).toBeCloseTo(deltaA + (-40 * 30) / 55);
  });

  it('splits negative slack evenly when nothing is shrinkable', () => {
    const offsets: number[] = [];
    const laid = stack({
      blocks: [
        {
          top: 20,
          bottom: 30,
          draw: dy => {
            offsets.push(dy);
            return ['a'];
          },
        },
      ],
      design: { top: 0, bottom: 30 },
      edges: { top: 0, bottom: 20 },
    });

    expect(laid.slack).toBe(-10);
    void laid.draw();
    // One present block + tail: both gaps take -10 / 2, so dy = 20 - 20 - 5.
    expect(offsets).toEqual([-5]);
  });
});

describe('fitRows', () => {
  it('picks the largest fitting row count without drawing trial layouts', () => {
    let draws = 0;
    const selected = fitRows(3, rows =>
      stack({
        blocks: [
          {
            top: 0,
            bottom: 50,
            height: rows * 30,
            draw: () => {
              draws += 1;
              return ['row'];
            },
          },
        ],
        design: { top: 0, bottom: 50 },
        edges: { top: 0, bottom: 80 },
      })
    );

    expect(selected).toBe(2);
    expect(draws).toBe(0);
  });

  it('returns the requested count when all rows fit or at most one could fit', () => {
    let draws = 0;
    const layout = (_rows: number) =>
      stack({
        blocks: [
          {
            top: 0,
            bottom: 10,
            draw: () => {
              draws += 1;
              return ['row'];
            },
          },
        ],
        design: { top: 0, bottom: 10 },
        edges: { top: 0, bottom: 10 },
      });

    expect(fitRows(3, layout)).toBe(3);
    expect(fitRows(1, () => ({ slack: -100 }))).toBe(1);
    expect(draws).toBe(0);
  });
});

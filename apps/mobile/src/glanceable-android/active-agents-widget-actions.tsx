/* eslint-disable react-native/no-inline-styles -- the Android widget host requires native style objects */
'use no memo';

import { type ReactNode } from 'react';
import { FlexWidget, OverlapWidget, TextWidget } from 'react-native-android-widget';

import { LAUNCHER_NEW_AGENT_URL } from '@/lib/launcher-surfaces';

import { glyph, plusStrokes } from './active-agents-widget-glyphs';
import {
  CARD_PAD,
  estimateWidth,
  type Frame,
  PAD,
  place,
  type Rect,
  textAlign,
} from './active-agents-widget-parts';

/** Android's minimum touch target: the trailing `+` reaches it on every class. */
const ACTION_TARGET = 48;

/** The Small/Medium/Large header's round glyphs: 24dp, their tops on the cards' padding line. */
export const HEADER_GLYPH = { cy: CARD_PAD + 12, r: 12, pad: CARD_PAD } as const;

/** An invisible touch target over the `+` action; it may reach into the padding band. */
function createTarget(f: Frame, rect: Rect) {
  return (
    <FlexWidget
      key="create-target"
      clickAction="OPEN_URI"
      clickActionData={{ uri: LAUNCHER_NEW_AGENT_URL }}
      accessibilityLabel={f.props.actions.newAgentLabel}
      style={place(f, rect)}
    />
  );
}

/** A target's 48dp-tall band (the cell's height when shorter) centred on `cy`, kept in the cell. */
function band(f: Frame, cy: number) {
  const height = Math.min(ACTION_TARGET, f.height);
  return { y: Math.min(Math.max(0, cy - height / 2), f.height - height), height };
}

/**
 * The trailing `+` slot for a glyph of radius `r`. `+` never moves: it ends on
 * the class's padding line, so its target owns the trailing edge and starts at
 * the glyph or `width - ACTION_TARGET`, whichever is further left, so it covers
 * the glyph and always reaches Android's minimum touch target.
 */
function slots(f: Frame, r: number, pad: number) {
  const plusX = f.width - pad - 2 * r;
  const split = Math.min(plusX, f.width - ACTION_TARGET);
  return { plusX, split };
}

export function canCreate(f: Frame): boolean {
  const live = f.copy.statusKind === 'content' || f.copy.statusKind === 'empty';
  return live && (f.props.home?.canCreate ?? f.props.actions.newAgent);
}

/** Where the trailing action begins: `+`. Content ends a gap before it. */
export function actionsStart(f: Frame, r: number): number {
  return slots(f, r, PAD).plusX;
}

/**
 * `+`, round glyph of radius `r` at the trailing edge, centred on `cy`, inside
 * a `pad` band (14dp unless given).
 */
export function roundActions(
  f: Frame,
  spec: { cy: number; r: number; create: boolean; pad?: number }
) {
  const { cy, r } = spec;
  const { plusX, split } = slots(f, r, spec.pad ?? PAD);
  const { y, height } = band(f, cy);
  const nodes: ReactNode[] = [];
  if (spec.create) {
    nodes.push(
      glyph(f, 'create', { cx: plusX + r, cy, r }),
      createTarget(f, { x: split, y, width: f.width - split, height })
    );
  }
  return nodes;
}

/** Medium/Large: the header `+` at the trailing edge. */
export function pillActions(f: Frame, create: boolean) {
  const { cy, r, pad } = HEADER_GLYPH;
  const { plusX, split } = slots(f, r, pad);
  const { y, height } = band(f, cy);
  const nodes: ReactNode[] = [];
  if (create) {
    nodes.push(
      glyph(f, 'create', { cx: plusX + r, cy, r }),
      createTarget(f, { x: split, y, width: f.width - split, height })
    );
  }
  return nodes;
}

/** The secondary "New agent" pill that replaces the header `+` on an empty Medium/Large cell. */
export function newAgentPill(
  f: Frame,
  spec: { x: number; y: number; height: number; size: number; arm: number; centred: boolean }
) {
  const value = f.props.actions.newAgentLabel;
  const lead = spec.height;
  const natural = Math.ceil(estimateWidth(value, spec.size, true)) + lead + 12;
  const width = Math.min(f.width - 2 * CARD_PAD, Math.max(spec.centred ? 120 : 104, natural));
  const x = spec.centred ? (f.width - width) / 2 : spec.x;
  const children = [
    <OverlapWidget key="glyph" style={{ width: lead, height: spec.height }}>
      {plusStrokes('new', {
        size: spec.height,
        arm: spec.arm,
        color: f.paint.palette.foreground,
        width: 2,
      })}
    </OverlapWidget>,
    <FlexWidget key="label" style={{ width: 0, flex: 1 }}>
      <TextWidget
        text={value}
        maxLines={1}
        truncate="END"
        allowFontScaling={false}
        style={{
          width: 'match_parent',
          fontSize: spec.size,
          fontWeight: '600',
          color: f.paint.palette.foreground,
          textAlign: textAlign(f, 'start'),
        }}
      />
    </FlexWidget>,
  ];
  // eslint-disable-next-line unicorn/no-array-reverse -- Hermes lacks toReversed()
  const orderedChildren = f.paint.rtl ? [...children].reverse() : children;
  return [
    <FlexWidget
      key="new-agent-pill"
      style={{
        ...place(f, { x, y: spec.y, width, height: spec.height }),
        borderRadius: spec.height / 2,
        backgroundColor: f.paint.palette.secondary,
        flexDirection: 'row',
        alignItems: 'center',
      }}
    >
      {orderedChildren}
    </FlexWidget>,
    createTarget(f, { x, width, ...band(f, spec.y + spec.height / 2) }),
  ];
}

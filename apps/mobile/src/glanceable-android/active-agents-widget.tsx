/* eslint-disable react-native/no-inline-styles -- the Android widget host requires native style objects */
'use no memo';

import { type JSX, type ReactNode } from 'react';
import { jsx } from 'react/jsx-runtime';
import {
  FlexWidget,
  type FlexWidgetProps,
  type FlexWidgetStyle,
  ImageWidget,
  type ImageWidgetProps,
  OverlapWidget,
  type OverlapWidgetProps,
  TextWidget,
  type TextWidgetProps,
  type TextWidgetStyle,
  type WidgetInfo,
  type WidgetRepresentation,
} from 'react-native-android-widget';

import { darkColors, lightColors } from '@/lib/hooks/theme-colors.generated';
import { LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';

import { small } from './active-agents-widget-card';
import { large } from './active-agents-widget-large';
import { medium } from './active-agents-widget-medium';
import { type Frame, type Paint } from './active-agents-widget-parts';
import { row } from './active-agents-widget-row';
import { type Palette, type SceneChild, type SceneStyle } from './active-agents-widget-scene';
import { landscape, narrow } from './active-agents-widget-short';
import { type AndroidWidgetProps } from './widget-props';

import { ANDROID_WIDGET_NAME } from '../../plugins/android-widget-contract.js';

export const WIDGET_NAME = ANDROID_WIDGET_NAME;

/** The approved widget palettes; three surfaces have no app theme token. */
const LIGHT: Palette = {
  background: lightColors.background,
  foreground: lightColors.foreground,
  muted: lightColors.mutedForeground,
  warn: lightColors.warn,
  good: lightColors.good,
  info: lightColors.info,
  idle: lightColors.mutedForeground,
  primary: lightColors.primary,
  primaryForeground: lightColors.primaryForeground,
  secondary: lightColors.secondary,
  divider: '#E6E3DA',
};
const DARK: Palette = {
  background: darkColors.card,
  foreground: darkColors.foreground,
  muted: darkColors.mutedForeground,
  warn: darkColors.warn,
  good: darkColors.good,
  info: darkColors.info,
  idle: darkColors.mutedForeground,
  primary: darkColors.primary,
  primaryForeground: darkColors.primaryForeground,
  secondary: '#26262B',
  divider: '#2A2A30',
};

export type SizeClass = 'small' | 'medium' | 'large' | 'row' | 'narrow' | 'landscape';

/** Every launcher cell maps to one size class; its layout then fills the cell. */
export function sizeClassFor(width: number, height: number): SizeClass {
  if (height < 84) {
    return 'landscape';
  }
  if (height < 152) {
    return width < 220 ? 'narrow' : 'row';
  }
  if (width < 240) {
    return 'small';
  }
  return height < 300 ? 'medium' : 'large';
}

const LAYOUTS = { small, medium, large, row, narrow, landscape } as const;

type LayoutScene = { sizeClass: SizeClass; children: SceneChild[] };

let layoutPassCount = 0;

export function _resetLayoutPassCountForTests(): void {
  layoutPassCount = 0;
}

export function _getLayoutPassCountForTests(): number {
  return layoutPassCount;
}

/** Run the palette-neutral layout once: geometry, copy, keys and actions, with symbolic inks. */
function layoutWidget(props: AndroidWidgetProps, info: WidgetInfo, rtl: boolean): LayoutScene {
  layoutPassCount += 1;
  const paint: Paint = { rtl };
  const frame: Frame = {
    props,
    copy: props.homeCopy,
    paint,
    width: info.width,
    height: info.height,
  };
  const sizeClass = sizeClassFor(info.width, info.height);
  return { sizeClass, children: LAYOUTS[sizeClass](frame) };
}

type ProjectedStyle = FlexWidgetStyle & TextWidgetStyle;

/** Resolve symbolic palette tokens on color-bearing style properties; leave all geometry intact. */
function resolveStyle(style: SceneStyle, palette: Palette): ProjectedStyle {
  const { backgroundColor, borderColor, color, ...geometry } = style;
  return {
    ...geometry,
    ...(backgroundColor === undefined ? {} : { backgroundColor: palette[backgroundColor] }),
    ...(borderColor === undefined ? {} : { borderColor: palette[borderColor] }),
    ...(color === undefined ? {} : { color: palette[color] }),
  };
}

function projectScene(node: SceneChild, palette: Palette): ReactNode {
  if (node === null) {
    return null;
  }
  const style = resolveStyle(node.style, palette);
  if (node.type === 'text') {
    const props: TextWidgetProps = { text: node.text, style };
    if (node.maxLines !== undefined) {
      props.maxLines = node.maxLines;
    }
    if (node.truncate !== undefined) {
      props.truncate = node.truncate;
    }
    if (node.allowFontScaling !== undefined) {
      props.allowFontScaling = node.allowFontScaling;
    }
    return jsx(TextWidget, props, node.key);
  }
  if (node.type === 'image') {
    const props: ImageWidgetProps = {
      image: node.image,
      imageWidth: node.imageWidth,
      imageHeight: node.imageHeight,
      radius: node.radius,
      style,
    };
    return jsx(ImageWidget, props, node.key);
  }
  const props: FlexWidgetProps | OverlapWidgetProps = { style };
  if (node.clickAction !== undefined) {
    props.clickAction = node.clickAction;
  }
  if (node.clickActionData !== undefined) {
    props.clickActionData = node.clickActionData;
  }
  if (node.accessibilityLabel !== undefined) {
    props.accessibilityLabel = node.accessibilityLabel;
  }
  if (node.children !== undefined) {
    props.children = Array.isArray(node.children)
      ? node.children.map(child => projectScene(child, palette))
      : projectScene(node.children, palette);
  }
  return jsx(node.type === 'flex' ? FlexWidget : OverlapWidget, props, node.key);
}

function draw(props: AndroidWidgetProps, scene: LayoutScene, palette: Palette): JSX.Element {
  return (
    <OverlapWidget
      clickAction="OPEN_URI"
      clickActionData={{ uri: LAUNCHER_SESSION_URL_PREFIX }}
      accessibilityLabel={props.homeCopy.accessibilityLabel}
      style={{
        width: 'match_parent',
        height: 'match_parent',
        borderRadius: scene.sizeClass === 'landscape' ? 18 : 22,
        backgroundColor: palette.background,
        overflow: 'hidden',
      }}
    >
      {scene.children.map(child => projectScene(child, palette))}
    </OverlapWidget>
  );
}

export function renderActiveAgentsWidget(
  props: AndroidWidgetProps,
  info: WidgetInfo,
  rtl = false
): WidgetRepresentation {
  const scene = layoutWidget(props, info, rtl);
  return {
    light: draw(props, scene, LIGHT),
    dark: draw(props, scene, DARK),
  };
}

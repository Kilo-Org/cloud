import { type HexColor } from 'react-native-android-widget';

export type Palette = {
  background: HexColor;
  foreground: HexColor;
  muted: HexColor;
  warn: HexColor;
  good: HexColor;
  info: HexColor;
  idle: HexColor;
  primary: HexColor;
  primaryForeground: HexColor;
  secondary: HexColor;
  divider: HexColor;
};

export type SceneColor = keyof Palette;

export type SceneStyle = {
  marginLeft?: number;
  marginTop?: number;
  width?: number | 'match_parent';
  height?: number | 'match_parent';
  backgroundColor?: SceneColor;
  borderColor?: SceneColor;
  color?: SceneColor;
  borderRadius?: number;
  fontSize?: number;
  fontWeight?: 'normal' | '600' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
  flexDirection?: 'row';
  alignItems?: 'center';
  justifyContent?: 'flex-end' | 'flex-start';
  flexGap?: number;
  flex?: number;
  borderWidth?: number;
  borderBottomWidth?: number;
  borderTopLeftRadius?: number;
  borderTopRightRadius?: number;
  overflow?: 'hidden';
  rotation?: number;
};

type SceneBoxProps = {
  key?: string;
  style: SceneStyle;
  children?: SceneChild | SceneChild[];
  clickAction?: string;
  clickActionData?: { uri?: string; approvalKey?: string | null };
  accessibilityLabel?: string;
};

export type SceneNode =
  | ({ type: 'flex' } & SceneBoxProps)
  | ({ type: 'overlap' } & SceneBoxProps)
  | {
      type: 'text';
      key?: string;
      text: string;
      maxLines?: number;
      truncate?: 'END';
      allowFontScaling?: boolean;
      style: SceneStyle;
    }
  | {
      type: 'image';
      key?: string;
      image: number;
      imageWidth: number;
      imageHeight: number;
      radius: number;
      style: SceneStyle;
    };

export type SceneChild = SceneNode | null;

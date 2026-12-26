import defaultTerminalTheme from '../../default-terminal-theme.json';
import { type NativeTerminalTheme, type TerminalTheme } from './terminal.types';

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export const DEFAULT_TERMINAL_THEME: Required<TerminalTheme> = defaultTerminalTheme;

export function parseColor(value: string): number {
  if (!HEX.test(value)) {
    throw new Error(`Invalid terminal colour: ${value}`);
  }

  const hex = value.slice(1);
  const expanded =
    hex.length === 3
      ? hex
          .split('')
          .map(digit => digit + digit)
          .join('')
      : hex;
  const argb = expanded.length === 6 ? `ff${expanded}` : expanded;
  const unsigned = Number.parseInt(argb, 16);
  // The native theme carries a signed 32-bit ARGB int, so reinterpret the
  // unsigned value in that range.
  return unsigned > 2_147_483_647 ? unsigned - 4_294_967_296 : unsigned;
}

export function resolveTheme(theme: TerminalTheme = {}): NativeTerminalTheme {
  const ansi = theme.ansi ?? DEFAULT_TERMINAL_THEME.ansi;
  if (ansi.length !== 16) {
    throw new Error(`A terminal theme needs 16 ANSI colours, received ${ansi.length}`);
  }

  return {
    foreground: parseColor(theme.foreground ?? DEFAULT_TERMINAL_THEME.foreground),
    background: parseColor(theme.background ?? DEFAULT_TERMINAL_THEME.background),
    cursor: parseColor(theme.cursor ?? DEFAULT_TERMINAL_THEME.cursor),
    selection: parseColor(theme.selection ?? DEFAULT_TERMINAL_THEME.selection),
    ansi: ansi.map(color => parseColor(color)),
  };
}

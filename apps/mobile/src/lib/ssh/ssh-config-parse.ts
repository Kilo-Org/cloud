/**
 * A small reader for the OpenSSH client config format (`~/.ssh/config`).
 *
 * `ssh-config` on npm parses this format and is maintained, but its entry point
 * imports `node:child_process` and `node:os` at the top of the module, so Metro
 * cannot resolve it for Hermes. This reader covers the directives the importer
 * maps and keeps no Node dependency.
 */

import { findSegment } from './wildcard-match';

export type SshConfigEntry = Readonly<{ key: string; value: string }>;

type SshConfigBlockBase = Readonly<{ entries: SshConfigEntry[] }>;

/**
 * One section of a config file. `global` holds the directives before any
 * `Host` (a default for every host), `host` one `Host` line and the
 * directives under it, and `match` a `Match` block (a conditional default the
 * importer does not apply).
 */
export type SshConfigBlock =
  | (SshConfigBlockBase & { kind: 'global' })
  | (SshConfigBlockBase & { kind: 'host'; patterns: string[] })
  | (SshConfigBlockBase & { kind: 'match' });

function stripComment(line: string): string {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line.charAt(index);
    if (character === '"') {
      quoted = !quoted;
    } else if (character === '#' && !quoted && (index === 0 || /\s/.test(line.charAt(index - 1)))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function splitTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  for (const character of text) {
    if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && /\s/.test(character)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += character;
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/** The directive and its arguments: `Port 2222`, `Port=2222`, `Key "a b"`. */
function splitDirective(line: string): string[] {
  const withoutComment = stripComment(line);
  const equals = withoutComment.indexOf('=');
  const space = withoutComment.search(/\s/);
  if (equals > 0 && (space === -1 || equals < space)) {
    return [
      withoutComment.slice(0, equals).trim(),
      ...splitTokens(withoutComment.slice(equals + 1)),
    ];
  }
  return splitTokens(withoutComment);
}

export type SshConfigDirectiveRule = Readonly<{
  patterns: readonly string[] | null;
  value: string;
}>;

function segmentMatchesAt(segment: string, value: string, valueStart: number): boolean {
  for (let index = 0; index < segment.length; index += 1) {
    const patternCode = segment.codePointAt(index);
    if (patternCode !== 63 && patternCode !== value.codePointAt(valueStart + index)) {
      return false;
    }
  }
  return true;
}

/** Whether `pattern` matches `value` using OpenSSH `*` and `?` wildcards only. */
function wildcardMatches(pattern: string, value: string): boolean {
  const lowerPattern = pattern.toLowerCase();
  const lowerValue = value.toLowerCase();
  const segments = lowerPattern.split('*');
  if (segments.length === 1) {
    const segment = segments.at(0) ?? '';
    return segment.length === lowerValue.length && segmentMatchesAt(segment, lowerValue, 0);
  }
  const first = segments.at(0) ?? '';
  if (
    first.length > 0 &&
    (lowerValue.length < first.length || !segmentMatchesAt(first, lowerValue, 0))
  ) {
    return false;
  }
  const last = segments.at(-1) ?? '';
  const lastStart = lowerValue.length - last.length;
  if (
    lastStart < first.length ||
    (last.length > 0 && !segmentMatchesAt(last, lowerValue, lastStart))
  ) {
    return false;
  }
  let valueIndex = first.length;
  for (let index = 1; index < segments.length - 1; index += 1) {
    const segment = segments.at(index) ?? '';
    if (segment.length > 0) {
      const found = findSegment({
        segment,
        value: lowerValue,
        from: valueIndex,
        maxStart: lastStart - segment.length,
      });
      if (found === -1) {
        return false;
      }
      valueIndex = found + segment.length;
    }
  }
  return true;
}

function hostLineMatches(patterns: readonly string[], alias: string): boolean {
  let positiveMatch = false;
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (wildcardMatches(pattern.slice(1), alias)) {
        return false;
      }
    } else if (pattern.length > 0 && wildcardMatches(pattern, alias)) {
      positiveMatch = true;
    }
  }
  return positiveMatch;
}

function ruleOfBlock(block: SshConfigBlock, key: string): SshConfigDirectiveRule | null {
  if (block.kind === 'match') {
    return null;
  }
  const value = block.entries.find(entry => entry.key === key)?.value;
  if (value === undefined) {
    return null;
  }
  if (block.kind === 'global') {
    return { patterns: null, value };
  }
  return block.patterns.length > 0 ? { patterns: block.patterns, value } : null;
}

/**
 * The first value of `key` from each global or `Host` block in file order,
 * stopping after the first unconditional rule that matches every host.
 */
export function directiveRulesOf(
  blocks: readonly SshConfigBlock[],
  key: string
): SshConfigDirectiveRule[] {
  const rules: SshConfigDirectiveRule[] = [];
  for (const block of blocks) {
    const rule = ruleOfBlock(block, key);
    if (rule !== null) {
      rules.push(rule);
      const unconditional =
        rule.patterns === null ||
        (rule.patterns.some(pattern => pattern === '*') &&
          !rule.patterns.some(pattern => pattern.startsWith('!')));
      if (unconditional) {
        break;
      }
    }
  }
  return rules;
}

/** The first rule in file order that matches `alias`. */
export function firstDirectiveForHost(
  rules: readonly SshConfigDirectiveRule[],
  alias: string
): string | null {
  for (const rule of rules) {
    if (rule.patterns === null || hostLineMatches(rule.patterns, alias)) {
      return rule.value;
    }
  }
  return null;
}

export function parseSshConfig(text: string): SshConfigBlock[] {
  const blocks: SshConfigBlock[] = [{ kind: 'global', entries: [] }];
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));

  for (const line of lines) {
    const [directive = '', ...args] = splitDirective(line);
    const key = directive.toLowerCase();
    if (key === 'host') {
      blocks.push({ kind: 'host', patterns: args, entries: [] });
    } else if (key === 'match') {
      blocks.push({ kind: 'match', entries: [] });
    } else if (key.length > 0) {
      blocks.at(-1)?.entries.push({ key, value: args.join(' ').trim() });
    }
  }
  return blocks;
}

import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_UNKNOWN_SUBTYPES,
  assistantUnknownSubtype,
  readAssistantUnknownSubtype,
} from './assistant-unknown-subtype.js';

describe('assistantUnknownSubtype', () => {
  it('keeps every listed native type as itself', () => {
    for (const subtype of ASSISTANT_UNKNOWN_SUBTYPES) {
      expect(assistantUnknownSubtype(subtype)).toBe(subtype);
    }
  });

  it('maps an unlisted native type to the closed other value', () => {
    expect(assistantUnknownSubtype('provider.new-error')).toBe('other');
    expect(assistantUnknownSubtype('constructor')).toBe('other');
  });

  it('has no subtype for a missing or non-string native type', () => {
    expect(assistantUnknownSubtype(undefined)).toBeUndefined();
    expect(assistantUnknownSubtype(null)).toBeUndefined();
    expect(assistantUnknownSubtype('')).toBeUndefined();
    expect(assistantUnknownSubtype(42)).toBeUndefined();
  });
});

describe('readAssistantUnknownSubtype', () => {
  it('reads the subtype the native error adapter attached', () => {
    expect(
      readAssistantUnknownSubtype({ name: 'APIError', data: { nativeType: 'tool.execution' } })
    ).toBe('tool.execution');
  });

  it('ignores an error without the attached subtype', () => {
    expect(readAssistantUnknownSubtype({ name: 'APIError', data: {} })).toBeUndefined();
    expect(readAssistantUnknownSubtype('failed')).toBeUndefined();
    expect(readAssistantUnknownSubtype(undefined)).toBeUndefined();
  });

  it('closes an unlisted attached value to other', () => {
    expect(readAssistantUnknownSubtype({ data: { nativeType: 'provider.new-error' } })).toBe(
      'other'
    );
  });
});

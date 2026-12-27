import { isToolAskSubtype, stripImageContext } from './message-utils';

describe('isToolAskSubtype', () => {
  it.each(['tool', 'use_mcp_tool', 'command'])('returns true for %s asks', ask => {
    expect(isToolAskSubtype(ask)).toBe(true);
  });

  it.each([undefined, '', 'followup', 'api_req_started', 'completion_result'])(
    'returns false for %s asks',
    ask => {
      expect(isToolAskSubtype(ask)).toBe(false);
    }
  );
});

describe('stripImageContext', () => {
  it('returns text unchanged when there is no trailing image context block', () => {
    expect(stripImageContext('Hello world')).toBe('Hello world');
    expect(stripImageContext('Keep <available_images>unclosed')).toBe(
      'Keep <available_images>unclosed'
    );
    expect(stripImageContext('Keep </available_images>')).toBe('Keep </available_images>');
  });

  it('strips the trailing block, trailing whitespace, and preceding newlines', () => {
    expect(
      stripImageContext('Look at this\n\n<available_images>a.png</available_images>  \n')
    ).toBe('Look at this');
    expect(stripImageContext('Look at this \n\n<available_images>a.png</available_images>')).toBe(
      'Look at this '
    );
    expect(
      stripImageContext(
        'before<available_images>one</available_images>after<available_images>two</available_images>'
      )
    ).toBe('before');
  });

  it('handles long newline runs and payloads without regex backtracking', () => {
    const text = `${'\n'.repeat(50_000)}<available_images>${'x'.repeat(50_000)}</available_images>`;
    let result = 'not-run';
    const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
      throw new Error('stripImageContext should not use regex matching');
    });
    try {
      result = stripImageContext(text);
    } finally {
      exec.mockRestore();
    }
    expect(result).toBe('');
  });
});

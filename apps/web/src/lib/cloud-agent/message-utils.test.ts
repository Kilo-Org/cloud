import { isToolAskSubtype } from './message-utils';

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

import {
  GATEWAY_HEADER_VALUE_MAX_LENGTH,
  MAX_DECIDE_METADATA_LENGTH,
  MAX_PARENT_SESSION_ID_LENGTH,
} from '@kilocode/auto-routing-contracts';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH as WEB_SHARED_HEADER_LIMIT } from './header-limits';

describe('header limits', () => {
  it('keeps the canonical gateway header cap at 500 characters', () => {
    expect(GATEWAY_HEADER_VALUE_MAX_LENGTH).toBe(500);
  });

  it('lets the auto-routing contracts accept every header value the gateway accepts', () => {
    expect(MAX_PARENT_SESSION_ID_LENGTH).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
    expect(MAX_DECIDE_METADATA_LENGTH).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
    expect(WEB_SHARED_HEADER_LIMIT).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
  });
});

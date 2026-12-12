import { MAX_PARENT_SESSION_ID_LENGTH } from '@kilocode/auto-routing-contracts';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from './header-limits';

describe('header limits', () => {
  it('lets the auto-routing worker accept every parent session id the gateway accepts', () => {
    // The gateway reads the parent session from a client header bounded here, and the worker's
    // decide payload repeats the bound because the contracts package cannot import web-shared.
    expect(MAX_PARENT_SESSION_ID_LENGTH).toBe(GATEWAY_HEADER_VALUE_MAX_LENGTH);
  });
});

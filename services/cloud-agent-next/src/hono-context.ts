import type { Env, RequestAuthContext } from './types.js';

export type HonoContext = {
  Bindings: Env;
  Variables: RequestAuthContext;
};

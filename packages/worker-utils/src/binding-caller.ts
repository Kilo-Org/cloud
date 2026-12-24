/**
 * Who called an RPC entrypoint, from the `props.caller` its service binding declares. Only the
 * binding's own Wrangler config sets `props`; the calling code cannot change them.
 *
 * `unnamed` is a binding that declares no caller. A receiver admits it only until every binding it
 * expects names itself, then must refuse it like `refused`.
 */
export type BindingCaller = 'allowed' | 'unnamed' | 'refused';

export function classifyBindingCaller(props: unknown, allowed: readonly string[]): BindingCaller {
  const caller =
    typeof props === 'object' && props !== null && 'caller' in props ? props.caller : undefined;
  if (caller === undefined) return 'unnamed';
  return typeof caller === 'string' && allowed.includes(caller) ? 'allowed' : 'refused';
}

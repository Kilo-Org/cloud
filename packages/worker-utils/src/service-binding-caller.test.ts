import { describe, expect, it } from 'vitest';
import { serviceBindingCallerSchema, serviceBindingProps } from './service-binding-caller';

const schema = serviceBindingCallerSchema(['sender-a', 'sender-b']);

describe('service binding caller', () => {
  it.each(['sender-a', 'sender-b'])('accepts exactly the allowlisted caller %s', caller => {
    expect(schema.parse({ caller })).toEqual({ caller });
  });

  it.each([undefined, {}, { caller: 'sender-c' }, { caller: 'sender-a', extra: true }])(
    'refuses %j',
    props => expect(schema.safeParse(props).success).toBe(false)
  );

  it('has no caller if the context is missing or unavailable', () => {
    expect(serviceBindingProps({})).toBeUndefined();
    expect(
      serviceBindingProps({
        get executionCtx(): never {
          throw new Error('No execution context');
        },
      })
    ).toBeUndefined();
  });
});

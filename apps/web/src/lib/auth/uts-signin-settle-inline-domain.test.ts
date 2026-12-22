import { inlineSsoDomainForEmail } from './uts-signin-settle';

describe('inlineSsoDomainForEmail', () => {
  it.each([
    ['member@example.test', 'example.test'],
    ['Member@Example.Test', 'example.test'],
    ['member@xn--mnchen-3ya.test', 'xn--mnchen-3ya.test'],
    ['member@XN--MNCHEN-3YA.TEST', 'xn--mnchen-3ya.test'],
  ])('inline-reads %j as %j', (email, expected) => {
    expect(inlineSsoDomainForEmail(email)).toBe(expected);
  });

  it.each([
    'member@münchen.test',
    'member@MÜNCHEN.TEST',
    'member@ｇmail.com',
    'member@sub.münchen.test',
    'not-an-email',
    'member@',
    'member@localhost',
  ])('falls back for %j', email => {
    expect(inlineSsoDomainForEmail(email)).toBeNull();
  });
});

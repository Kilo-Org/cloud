import { MOBILE_UTS_REDIRECT } from './uts-config';

const codeShape = /^[A-Za-z0-9_-]{43}$/;

export type MobileCallback = { kind: 'code'; code: string } | { kind: 'refused' } | null;

export function readMobileCallback(url: string, state: string, issuer: string): MobileCallback {
  const [path, query] = url.split('?');
  if (
    path !== MOBILE_UTS_REDIRECT ||
    query === undefined ||
    url.indexOf('?') !== url.lastIndexOf('?') ||
    url.includes('#')
  ) {
    return null;
  }
  const params = new URLSearchParams(query);
  const states = params.getAll('state');
  const issuers = params.getAll('iss');
  if (states.length !== 1 || states[0] !== state || issuers.length !== 1 || issuers[0] !== issuer) {
    return null;
  }
  const codes = params.getAll('code');
  const [code] = codes;
  if (codes.length === 1 && code && codeShape.test(code) && !params.has('error')) {
    return { kind: 'code', code };
  }
  if (params.getAll('error').length === 1 && !params.has('code')) {
    return { kind: 'refused' };
  }
  return null;
}

import { redirect } from 'next/navigation';
import VerifyMagicLinkPage from './page';

jest.mock('next/navigation', () => ({
  redirect: jest.fn(),
}));

describe('VerifyMagicLinkPage', () => {
  it('redirects legacy magic-link arrivals to UTS sign-in', () => {
    VerifyMagicLinkPage();
    expect(redirect).toHaveBeenCalledWith('/users/sign_in');
  });
});

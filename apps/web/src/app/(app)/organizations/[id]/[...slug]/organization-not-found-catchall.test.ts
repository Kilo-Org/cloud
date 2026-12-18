export {};

const mockGetUserFromAuthOrRedirect = jest.fn();
const mockNotFound = jest.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});

jest.mock('next/navigation', () => ({
  notFound: mockNotFound,
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
}));

describe('OrganizationUnknownRoutePage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('triggers notFound() for authenticated unknown organization routes', async () => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
    const { default: OrganizationUnknownRoutePage } = await import('./page');

    await expect(OrganizationUnknownRoutePage()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockNotFound).toHaveBeenCalledTimes(1);
  });

  it('propagates the sign-in redirect for unauthenticated requests', async () => {
    mockGetUserFromAuthOrRedirect.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const { default: OrganizationUnknownRoutePage } = await import('./page');

    await expect(OrganizationUnknownRoutePage()).rejects.toThrow('NEXT_REDIRECT');
    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockNotFound).not.toHaveBeenCalled();
  });
});

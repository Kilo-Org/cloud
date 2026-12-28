import { repositoryIdKey } from './repository-id';

describe('repositoryIdKey', () => {
  it('keeps a numeric and a string ID apart', () => {
    expect(repositoryIdKey(17)).not.toBe(repositoryIdKey('17'));
  });

  it('gives the same key for the same typed ID', () => {
    expect(repositoryIdKey('a-1')).toBe(repositoryIdKey('a-1'));
    expect(repositoryIdKey(42)).toBe(repositoryIdKey(42));
  });
});

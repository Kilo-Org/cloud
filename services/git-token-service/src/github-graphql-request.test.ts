import { Kind } from 'graphql';
import { describe, expect, it } from 'vitest';
import {
  decodeGitHubGraphqlRequest,
  type DecodedGitHubGraphqlRequest,
} from './github-graphql-request.js';

const invalid = { ok: false, reason: 'invalid_upstream_request' };
const notAllowed = { ok: false, reason: 'operation_not_allowed' };

function decode(body: unknown, singleOperation: boolean) {
  return decodeGitHubGraphqlRequest(body, { singleOperation });
}

function decodeOk(body: unknown, singleOperation: boolean): DecodedGitHubGraphqlRequest {
  const result = decode(body, singleOperation);
  if (!result.ok) throw new Error(`expected success, got ${result.reason}`);
  return result.value;
}

function readFirstFieldArguments(
  decoded: DecodedGitHubGraphqlRequest,
  allowed?: readonly string[]
): Record<string, unknown> {
  const selection = decoded.operation.selectionSet.selections[0];
  if (!selection || selection.kind !== Kind.FIELD) throw new Error('expected field selection');
  return decoded.readArguments(selection.arguments, allowed);
}

describe('decodeGitHubGraphqlRequest', () => {
  it('validates the strict JSON request envelope', () => {
    for (const body of [
      null,
      {},
      { query: '' },
      { query: 'x'.repeat(65_537) },
      { query: '{ viewer { login } }', extra: true },
      { query: '{ viewer { login } }', variables: 'not-an-object' },
      { query: '{ viewer { login } }', operationName: '' },
      { query: '{ viewer { login } }', operationName: 1 },
    ]) {
      expect(decode(body, false)).toEqual(invalid);
      expect(decode(body, true)).toEqual(invalid);
    }
    expect(
      decodeOk(
        { query: 'query Viewer { viewer { login } }', variables: null, operationName: null },
        true
      ).operation.name?.value
    ).toBe('Viewer');
  });

  it('selects a named operation for legacy requests with multiple operations', () => {
    const body = {
      query: 'query First { viewer { login } } query Second { viewer { login } }',
      operationName: 'Second',
    };
    expect(decodeOk(body, false).operation.name?.value).toBe('Second');
    expect(decode({ ...body, operationName: undefined }, false)).toEqual(notAllowed);
    expect(decode({ ...body, operationName: 'Missing' }, false)).toEqual(notAllowed);
  });

  it('requires exactly one operation for task requests before fragment validation', () => {
    const multiWithDuplicateFragments = {
      query: `
        query First { viewer { login } }
        query Second { viewer { login } }
        fragment Viewer on Query { viewer { login } }
        fragment Viewer on Query { viewer { login } }
      `,
      operationName: 'First',
    };
    expect(decode(multiWithDuplicateFragments, true)).toEqual(notAllowed);
    expect(decode(multiWithDuplicateFragments, false)).toEqual(invalid);
  });

  it('validates the selected operation name and rejects subscriptions in both modes', () => {
    const named = { query: 'query Viewer { viewer { login } }' };
    expect(decodeOk({ ...named, operationName: 'Viewer' }, true).operation.name?.value).toBe(
      'Viewer'
    );
    expect(decode({ ...named, operationName: 'Other' }, true)).toEqual(notAllowed);
    for (const singleOperation of [false, true]) {
      expect(decode({ query: 'subscription { viewer { login } }' }, singleOperation)).toEqual(
        notAllowed
      );
    }
  });

  it('rejects duplicate fragments, variables, and non-operation definitions', () => {
    for (const singleOperation of [false, true]) {
      expect(
        decode(
          {
            query: `query { viewer { login } }
              fragment F on Query { viewer { login } }
              fragment F on Query { viewer { login } }`,
          },
          singleOperation
        )
      ).toEqual(invalid);
      expect(
        decode(
          {
            query: `query($id: ID, $id: ID) { viewer { login } }`,
          },
          singleOperation
        )
      ).toEqual(invalid);
      expect(
        decode(
          {
            query: `query { viewer { login } }
              type Query { viewer: String }`,
          },
          singleOperation
        )
      ).toEqual(invalid);
    }
  });

  it('resolves variables and rejects undeclared variables and duplicate inputs', () => {
    const resolved = decodeOk(
      {
        query: 'query($login: String = "acme", $id: ID) { user(login: $login, id: $id) { id } }',
        variables: { id: 'U_1' },
      },
      false
    );
    expect(readFirstFieldArguments(resolved)).toEqual({ login: 'acme', id: 'U_1' });

    const undeclared = decodeOk({ query: 'query { user(login: $login) { id } }' }, false);
    expect(() => readFirstFieldArguments(undeclared)).toThrow('undeclared variable');

    const duplicateInput = decodeOk(
      { query: 'query { user(input: { a: 1, a: 2 }) { id } }' },
      false
    );
    expect(() => readFirstFieldArguments(duplicateInput)).toThrow('duplicate input field');

    const duplicateArgument = decodeOk(
      { query: 'query { user(login: "a", login: "b") { id } }' },
      false
    );
    expect(() => readFirstFieldArguments(duplicateArgument)).toThrow('duplicate argument');
  });

  it('enforces argument allowlists and pagination bounds only for task requests', () => {
    const query = 'query { search(query: "repo:acme/repo", first: 5) { issueCount } }';
    const decoded = decodeOk({ query }, true);
    expect(readFirstFieldArguments(decoded, ['query', 'first'])).toEqual({
      query: 'repo:acme/repo',
      first: 5,
    });
    expect(() => readFirstFieldArguments(decoded, ['query'])).toThrow('unsupported argument');
    expect(() => readFirstFieldArguments(decoded, [])).toThrow('unsupported argument');

    for (const argument of ['first', 'last']) {
      for (const bound of [0, 101, 1.5, '5']) {
        const boundLiteral = JSON.stringify(bound);
        const body = {
          query: `query { search(query: "repo:acme/repo", ${argument}: ${boundLiteral}) { issueCount } }`,
        };
        expect(() => readFirstFieldArguments(decodeOk(body, true), ['query', argument])).toThrow(
          'pagination limit'
        );
        expect(
          readFirstFieldArguments(decodeOk(body, false), ['query', argument])[argument]
        ).toEqual(bound);
      }
    }

    for (const argument of ['first', 'last']) {
      const query = `query($bound: Int!) { search(query: "repo:acme/repo", ${argument}: $bound) { issueCount } }`;
      expect(
        readFirstFieldArguments(decodeOk({ query, variables: { bound: 100 } }, true), [
          'query',
          argument,
        ])[argument]
      ).toBe(100);
      for (const bound of [0, 101, 1.5, '5']) {
        expect(() =>
          readFirstFieldArguments(decodeOk({ query, variables: { bound } }, true), [
            'query',
            argument,
          ])
        ).toThrow('pagination limit');
      }
      const defaultQuery = `query($bound: Int = 101) { search(query: "repo:acme/repo", ${argument}: $bound) { issueCount } }`;
      expect(() =>
        readFirstFieldArguments(decodeOk({ query: defaultQuery }, true), ['query', argument])
      ).toThrow('pagination limit');
    }
  });

  it('keeps decoded argument maps prototype-free', () => {
    const decoded = decodeOk({ query: 'query { f(__proto__: "safe") { id } }' }, false);
    const args = readFirstFieldArguments(decoded);
    expect(Object.getPrototypeOf(args)).toBeNull();
    expect(Object.hasOwn(args, '__proto__')).toBe(true);
    expect(args.__proto__).toBe('safe');
  });
});

import {
  Kind,
  OperationTypeNode,
  valueFromASTUntyped,
  type ArgumentNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type ValueNode,
} from 'graphql';
import { z } from 'zod';
import { parseGitHubGraphqlDocument } from './github-graphql-parse-cache.js';

const MAX_GRAPHQL_QUERY_CHARS = 65_536;
const requestSchema = z
  .object({
    query: z.string().min(1).max(MAX_GRAPHQL_QUERY_CHARS),
    variables: z.record(z.string(), z.unknown()).nullable().optional(),
    operationName: z.string().min(1).nullable().optional(),
  })
  .strict();

type FailureReason = 'invalid_upstream_request' | 'operation_not_allowed';

export interface DecodedGitHubGraphqlRequest {
  operation: OperationDefinitionNode;
  fragments: Map<string, FragmentDefinitionNode>;
  readArguments: (
    nodes: readonly ArgumentNode[] | undefined,
    allowed?: readonly string[]
  ) => Record<string, unknown>;
}

type DecodeResult =
  | { ok: true; value: DecodedGitHubGraphqlRequest }
  | { ok: false; reason: FailureReason };

function deny(reason: FailureReason): DecodeResult {
  return { ok: false, reason };
}

function selectOperation(
  operations: readonly OperationDefinitionNode[],
  operationName: string | null | undefined
): OperationDefinitionNode | null {
  if (!operationName) return operations.length === 1 ? operations[0] : null;
  const matches = operations.filter(operation => operation.name?.value === operationName);
  return matches.length === 1 ? matches[0] : null;
}

function decodeOperation(
  operation: OperationDefinitionNode,
  fragments: Map<string, FragmentDefinitionNode>,
  variablesInput: Record<string, unknown> | null | undefined,
  enforcePaginationBounds: boolean
): DecodeResult {
  const variables: Record<string, unknown> = { __proto__: null };
  const declared = new Set<string>();
  for (const definition of operation.variableDefinitions ?? []) {
    const name = definition.variable.name.value;
    if (declared.has(name)) return deny('invalid_upstream_request');
    declared.add(name);
    variables[name] = Object.hasOwn(variablesInput ?? {}, name)
      ? variablesInput?.[name]
      : definition.defaultValue
        ? valueFromASTUntyped(definition.defaultValue)
        : undefined;
  }

  const readValue = (node: ValueNode): unknown => {
    if (node.kind === Kind.VARIABLE && !declared.has(node.name.value))
      throw new Error('undeclared variable');
    if (node.kind === Kind.OBJECT) {
      const names = node.fields.map(field => field.name.value);
      if (new Set(names).size !== names.length) throw new Error('duplicate input field');
      for (const field of node.fields) readValue(field.value);
    }
    if (node.kind === Kind.LIST) for (const value of node.values) readValue(value);
    return valueFromASTUntyped(node, variables);
  };

  const readArguments = (
    nodes: readonly ArgumentNode[] | undefined,
    allowed?: readonly string[]
  ): Record<string, unknown> => {
    const values: Record<string, unknown> = { __proto__: null };
    for (const node of nodes ?? []) {
      if (allowed !== undefined && !allowed.includes(node.name.value))
        throw new Error('unsupported argument');
      if (Object.hasOwn(values, node.name.value)) throw new Error('duplicate argument');
      const value = readValue(node.value);
      if (
        enforcePaginationBounds &&
        (node.name.value === 'first' || node.name.value === 'last') &&
        (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100)
      )
        throw new Error('pagination limit');
      values[node.name.value] = value;
    }
    return values;
  };

  return { ok: true, value: { operation, fragments, readArguments } };
}

export function decodeGitHubGraphqlRequest(
  body: unknown,
  options: { singleOperation: boolean }
): DecodeResult {
  const request = requestSchema.safeParse(body);
  if (!request.success) return deny('invalid_upstream_request');

  const document = parseGitHubGraphqlDocument(request.data.query);
  const operations: OperationDefinitionNode[] = [];
  const fragments = new Map<string, FragmentDefinitionNode>();
  let invalidDefinitions = false;
  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      operations.push(definition);
    } else if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      if (fragments.has(definition.name.value)) invalidDefinitions = true;
      else fragments.set(definition.name.value, definition);
    } else {
      invalidDefinitions = true;
    }
  }

  if (!options.singleOperation && invalidDefinitions) return deny('invalid_upstream_request');
  const operation = options.singleOperation
    ? operations.length === 1
      ? operations[0]
      : null
    : selectOperation(operations, request.data.operationName);
  if (!operation || operation.operation === OperationTypeNode.SUBSCRIPTION) {
    return deny('operation_not_allowed');
  }
  if (options.singleOperation) {
    if (request.data.operationName && request.data.operationName !== operation.name?.value) {
      return deny('operation_not_allowed');
    }
    if (invalidDefinitions) return deny('invalid_upstream_request');
  }
  return decodeOperation(operation, fragments, request.data.variables, options.singleOperation);
}

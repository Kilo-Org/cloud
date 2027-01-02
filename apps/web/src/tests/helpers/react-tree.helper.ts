import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';

export type TestElementProps = {
  children?: React.ReactNode;
  state?: unknown;
} & Record<string, unknown>;

export type TestElement = React.ReactElement<TestElementProps>;

export function childNodes(node: React.ReactNode): React.ReactNode[] {
  if (Array.isArray(node)) return node.flatMap(childNodes);
  return node == null ? [] : [node];
}

export function collectElements(node: React.ReactNode): TestElement[] {
  if (!React.isValidElement<TestElementProps>(node)) return [];
  return [node, ...childNodes(node.props.children).flatMap(collectElements)];
}

export function hydratedQueryData(node: React.ReactNode, key: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  try {
    hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
    return client.getQueryData(key);
  } finally {
    client.clear();
  }
}

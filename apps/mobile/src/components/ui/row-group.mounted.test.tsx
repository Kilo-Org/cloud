/* eslint-disable typescript-eslint/no-deprecated -- DOM-free mounted React Native layout regression tests. */
import { type ReactElement, useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Text } from '@/components/ui/text';
import { act, TestRenderer } from '@/test/renderer';

import { RowGroup, RowGroupItem } from './row-group';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function renderGroup(element: ReactElement) {
  act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  if (!renderer) {
    throw new Error('Missing RowGroup renderer');
  }
  return renderer.root;
}

function classesOf(node: TestRenderer.ReactTestInstance): string[] {
  return String(node.props.className ?? '').split(' ');
}

function first(node: TestRenderer.ReactTestInstance | undefined): TestRenderer.ReactTestInstance {
  if (node === undefined) {
    throw new Error('Missing node');
  }
  return node;
}

function item(position: 'only' | 'first' | 'middle' | 'last', leadingTile = false) {
  return (
    <RowGroupItem position={position} leadingTile={leadingTile}>
      <Text>{position}-row</Text>
    </RowGroupItem>
  );
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('RowGroup', () => {
  it('draws the surface and a separator between rows only', () => {
    const root = renderGroup(
      <RowGroup leadingTile>
        <Text>first-row</Text>
        <Text>last-row</Text>
      </RowGroup>
    );
    const group = root.findAll(node => Object.is(node.type, 'View'))[0];
    const separators = root.findAll(
      node => Object.is(node.type, 'View') && classesOf(node).includes('border-b-[0.5px]')
    );

    expect(classesOf(first(group))).toEqual(
      expect.arrayContaining(['overflow-hidden', 'rounded-xl', 'bg-secondary'])
    );
    expect(separators).toHaveLength(1);
    expect(classesOf(first(separators[0]))).toContain('ms-[54.5px]');
  });

  it('draws one separator per row when a fragment groups the middle rows', () => {
    const root = renderGroup(
      <RowGroup leadingTile>
        <Text>opening-row</Text>
        <>
          <Text>credit-activity-row</Text>
          <Text>invoices-row</Text>
        </>
        <Text>closing-row</Text>
      </RowGroup>
    );
    const rows = root.findAll(node => Object.is(node.type, 'Text'));

    expect(rows).toHaveLength(4);
    expect(
      root.findAll(
        node => Object.is(node.type, 'View') && classesOf(node).includes('border-b-[0.5px]')
      )
    ).toHaveLength(3);
  });

  it('keeps keyed rows mounted across inserts, removals, filtering and reordering', () => {
    const events: string[] = [];
    function Probe({ id }: { id: string }) {
      useEffect(() => {
        events.push(`mount:${id}`);
        return () => {
          events.push(`unmount:${id}`);
        };
      }, [id]);
      return <Text>{id}</Text>;
    }
    const row = (id: string) => <Probe key={id} id={id} />;
    const separatorsOf = (root: TestRenderer.ReactTestInstance) =>
      root.findAll(
        node => Object.is(node.type, 'View') && classesOf(node).includes('border-b-[0.5px]')
      );

    let root = renderGroup(
      <RowGroup>
        <>
          {row('a')}
          {row('b')}
        </>
        {[row('c'), row('d')]}
      </RowGroup>
    );
    expect(events).toEqual(['mount:a', 'mount:b', 'mount:c', 'mount:d']);
    expect(separatorsOf(root)).toHaveLength(3);
    events.length = 0;

    root = renderGroup(
      <RowGroup>
        <>
          {row('e')}
          {row('a')}
        </>
        {[row('d'), row('f'), row('c')]}
      </RowGroup>
    );
    expect([...events].sort()).toEqual(['mount:e', 'mount:f', 'unmount:b']);
    expect(separatorsOf(root)).toHaveLength(4);
    events.length = 0;

    root = renderGroup(
      <RowGroup>
        <>{row('a')}</>
        {[row('c'), row('d')]}
      </RowGroup>
    );
    expect([...events].sort()).toEqual(['unmount:e', 'unmount:f']);
    expect(separatorsOf(root)).toHaveLength(2);
  });

  it('scopes child keys to their enclosing array or fragment branch', () => {
    const events: string[] = [];
    function Probe({ id }: { id: string }) {
      useEffect(() => {
        events.push(`mount:${id}`);
        return () => {
          events.push(`unmount:${id}`);
        };
      }, [id]);
      return <Text>{id}</Text>;
    }

    renderGroup(
      <RowGroup>
        <>
          <Probe key="shared" id="left" />
        </>
        {[<Probe key="shared" id="right" />]}
      </RowGroup>
    );
    expect([...events].sort()).toEqual(['mount:left', 'mount:right']);
    events.length = 0;

    renderGroup(
      <RowGroup>
        <>{null}</>
        {[<Probe key="shared" id="right" />]}
      </RowGroup>
    );
    expect(events).toEqual(['unmount:left']);
  });
});

describe('RowGroupItem', () => {
  it('rounds both ends when it is the whole section', () => {
    const root = renderGroup(item('only'));
    const classes = classesOf(first(root.findAll(node => Object.is(node.type, 'View'))[0]));

    expect(classes).toEqual(
      expect.arrayContaining(['overflow-hidden', 'bg-secondary', 'rounded-xl'])
    );
    expect(root.findAll(node => classesOf(node).includes('border-b-[0.5px]'))).toHaveLength(0);
  });

  it.each<{
    position: 'first' | 'middle' | 'last';
    rounded: string;
    separator: boolean;
  }>([
    { position: 'first', rounded: 'rounded-t-xl', separator: true },
    { position: 'middle', rounded: '', separator: true },
    { position: 'last', rounded: 'rounded-b-xl', separator: false },
  ])('draws $position at its place in the section', ({ position, rounded, separator }) => {
    const root = renderGroup(item(position));
    const classes = classesOf(first(root.findAll(node => Object.is(node.type, 'View'))[0]));
    const separators = root.findAll(node => classesOf(node).includes('border-b-[0.5px]'));

    expect(classes).toContain('bg-secondary');
    if (rounded === '') {
      expect(classes.some(name => name.startsWith('rounded-'))).toBe(false);
    } else {
      expect(classes).toContain(rounded);
    }
    expect(separators).toHaveLength(separator ? 1 : 0);
  });

  it('insets the separator after a leading tile', () => {
    const tiled = renderGroup(item('first', true));
    const tiledSeparator = classesOf(
      first(tiled.findAll(node => classesOf(node).includes('border-b-[0.5px]'))[0])
    );
    const dotted = renderGroup(item('first', false));
    const dottedSeparator = classesOf(
      first(dotted.findAll(node => classesOf(node).includes('border-b-[0.5px]'))[0])
    );

    expect(tiledSeparator).toContain('ms-[54.5px]');
    expect(dottedSeparator).toContain('ms-4');
  });
});

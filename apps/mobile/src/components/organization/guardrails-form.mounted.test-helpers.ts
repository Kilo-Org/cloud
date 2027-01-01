/**
 * Shared fixture and mounted-tree helpers for the guardrails form suites.
 *
 * The saved configuration mirrors the router's output shape, and the node
 * helpers read the form's host stubs (`AccessibleStatus`, `Text`, `Pressable`)
 * the way both mounted suites assert on them.
 */
import { act } from '@/test/renderer';
import { type OrgGuardrails } from '@/lib/organization/guardrails-draft';

type WidgetProps = Record<string, unknown>;

export type TestNode = {
  type: unknown;
  props: WidgetProps;
  findAll(predicate: (node: TestNode) => boolean): TestNode[];
};

/** The saved configuration the form starts from, in the router's output shape. */
export function serverGuardrails(): OrgGuardrails {
  return {
    enabled: true,
    group_id: null,
    // The defaults (`createDefaultEnkryptInputDetectors` in web-shared):
    // the configuration the router answers for an organization that never
    // saved guardrails.
    detectors: {
      injection_attack: { enabled: true, action: 'log' },
      pii: { enabled: false, action: 'log', groups: ['api_key', 'credentials'] },
      keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
      topic_detector: { enabled: false, topic: [] },
      policy_violation: {
        enabled: false,
        action: 'block',
        format: 'rules',
        policy_text: '',
        rules: [],
      },
      toxicity: { enabled: false },
      nsfw: { enabled: false },
      bias: { enabled: false, action: 'log' },
      sponge_attack: { enabled: false },
    },
    output: {
      enabled: false,
      detectors: {
        pii: { enabled: false, action: 'block', groups: ['api_key', 'credentials'] },
        toxicity: { enabled: false, action: 'block' },
        nsfw: { enabled: false, action: 'block' },
        bias: { enabled: false, action: 'log' },
        keyword_detector: { enabled: false, action: 'block', banned_keywords: [] },
        topic_detector: { enabled: false, action: 'block', topic: [] },
        policy_violation: {
          enabled: false,
          action: 'block',
          format: 'rules',
          policy_text: '',
          rules: [],
        },
      },
    },
    output_available: false,
    invalid_saved_detectors: false,
    invalid_saved_output_detectors: false,
    groups: [],
    version: '0'.repeat(64),
  };
}

/** The strings a node's Text descendants render, by `children` prop. */
function textOf(node: TestNode): string {
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (value === null || value === undefined || typeof value === 'boolean') {
      return;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      parts.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        visit(child);
      }
      return;
    }
    // A React element carries its own text one level down.
    if (typeof value === 'object' && 'props' in value) {
      visit((value as { props: { children?: unknown } }).props.children);
    }
  };
  visit((node.props as WidgetProps).children);
  return parts.join(' ').replaceAll(/\s+/g, ' ').trim();
}

function findAll(root: TestNode, type: string): TestNode[] {
  return root.findAll(node => typeof node.type === 'string' && node.type === type);
}

/** The status line the form paints above its buttons. */
export function statusText(root: TestNode): string | undefined {
  const status = findAll(root, 'AccessibleStatus')[0];
  if (!status) {
    return undefined;
  }
  const message = (status.props as WidgetProps).message;
  return typeof message === 'string' ? message : undefined;
}

export function findLabelledButton(root: TestNode, label: string): TestNode | undefined {
  return findAll(root, 'Pressable').find(candidate => textOf(candidate) === label);
}

export function pressLabelledButton(root: TestNode, label: string): void {
  const node = findLabelledButton(root, label);
  if (!node) {
    throw new Error(`no button labelled ${label}`);
  }
  act(() => {
    ((node.props as WidgetProps).onPress as () => void)();
  });
}

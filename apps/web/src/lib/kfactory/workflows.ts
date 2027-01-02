import { z } from 'zod';

export const KFACTORY_WORKFLOW_SCHEMA_VERSION = 1 as const;
export const MAX_KFACTORY_WORKFLOW_NAME_CHARS = 64;
export const MAX_KFACTORY_WORKFLOW_BYTES = 64 * 1024;
export const MAX_KFACTORY_WORKFLOW_DOCUMENT_ROLES = 32;
export const MAX_KFACTORY_WORKFLOW_CONTEXT_SELECTORS = 32;
export const MAX_KFACTORY_WORKFLOW_MACHINE_STATES = 64;
export const MAX_KFACTORY_WORKFLOW_MACHINE_CONDITIONS = 64;
export const MAX_KFACTORY_WORKFLOW_MACHINE_TRANSITIONS = 128;
export const MAX_KFACTORY_WORKFLOW_MACHINE_VERSION = 1_000_000;
export const MAX_KFACTORY_WORKFLOW_TRANSITION_PRIORITY = 1_000;

export const KFACTORY_HANDOFF_KINDS = ['intermediate', 'attempt', 'final'] as const;
export const KFACTORY_DECOMPOSITION_STRATEGIES = [
  'single_unit',
  'milestone_groups',
  'parallel_branches',
] as const;
export const KFACTORY_CONSUMER_CHANGE_POLICIES = [
  'notify',
  'acknowledge',
  'revalidate',
  'block',
] as const;
export const KFACTORY_WORKFLOW_CONDITION_IMPLEMENTATIONS = [
  'manual:assertion',
  'builtin:document_role',
  'builtin:handoff_present',
  'builtin:artifact_accepted',
  'builtin:work_item_state',
] as const;

export const kfactoryHandoffKindSchema = z.enum(KFACTORY_HANDOFF_KINDS);
export const kfactoryConsumerChangePolicySchema = z.enum(KFACTORY_CONSUMER_CHANGE_POLICIES);
export type KFactoryHandoffKind = z.infer<typeof kfactoryHandoffKindSchema>;

const workflowNameSchema = z
  .string()
  .min(1)
  .max(MAX_KFACTORY_WORKFLOW_NAME_CHARS)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    'Workflow names must be lowercase, start with a letter or digit, and contain only letters, digits, and dashes'
  );

const kfactoryWorkflowConditionBase = {
  id: workflowNameSchema,
};

export const kfactoryWorkflowConditionSchema = z.discriminatedUnion('implementation', [
  z
    .object({
      ...kfactoryWorkflowConditionBase,
      implementation: z.literal(KFACTORY_WORKFLOW_CONDITION_IMPLEMENTATIONS[0]),
      bindings: z.object({}).strict(),
    })
    .strict(),
  z
    .object({
      ...kfactoryWorkflowConditionBase,
      implementation: z.literal(KFACTORY_WORKFLOW_CONDITION_IMPLEMENTATIONS[1]),
      bindings: z.object({ role: workflowNameSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...kfactoryWorkflowConditionBase,
      implementation: z.literal(KFACTORY_WORKFLOW_CONDITION_IMPLEMENTATIONS[2]),
      bindings: z.object({ kind: kfactoryHandoffKindSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...kfactoryWorkflowConditionBase,
      implementation: z.literal(KFACTORY_WORKFLOW_CONDITION_IMPLEMENTATIONS[3]),
      bindings: z.object({ role: workflowNameSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...kfactoryWorkflowConditionBase,
      implementation: z.literal(KFACTORY_WORKFLOW_CONDITION_IMPLEMENTATIONS[4]),
      bindings: z.object({ state: workflowNameSchema }).strict(),
    })
    .strict(),
]);
export type KFactoryWorkflowCondition = z.infer<typeof kfactoryWorkflowConditionSchema>;

export const kfactoryWorkflowContextSelectorSchema = z.discriminatedUnion('selector', [
  z
    .object({
      selector: z.literal('document_role'),
      role: workflowNameSchema,
    })
    .strict(),
  z
    .object({
      selector: z.literal('handoff_kind'),
      kind: kfactoryHandoffKindSchema,
    })
    .strict(),
  z
    .object({
      selector: z.literal('prerequisite_handoff_summary'),
    })
    .strict(),
  z
    .object({
      selector: z.literal('previous_attempt_summary'),
    })
    .strict(),
  z
    .object({
      selector: z.literal('unread_messages'),
    })
    .strict(),
]);
export type KFactoryWorkflowContextSelector = z.infer<typeof kfactoryWorkflowContextSelectorSchema>;

export const kfactoryWorkflowTransitionSchema = z
  .object({
    id: workflowNameSchema,
    from: workflowNameSchema,
    to: workflowNameSchema,
    conditions: z.array(workflowNameSchema).max(MAX_KFACTORY_WORKFLOW_MACHINE_CONDITIONS),
    priority: z.number().int().min(1).max(MAX_KFACTORY_WORKFLOW_TRANSITION_PRIORITY),
  })
  .strict();
export type KFactoryWorkflowTransition = z.infer<typeof kfactoryWorkflowTransitionSchema>;

const kfactoryWorkflowMachineBaseSchema = z
  .object({
    name: workflowNameSchema,
    version: z.number().int().min(1).max(MAX_KFACTORY_WORKFLOW_MACHINE_VERSION),
    states: z.array(workflowNameSchema).min(1).max(MAX_KFACTORY_WORKFLOW_MACHINE_STATES),
    initial: workflowNameSchema,
    terminal: z.array(workflowNameSchema).min(1).max(MAX_KFACTORY_WORKFLOW_MACHINE_STATES),
    conditions: z
      .array(kfactoryWorkflowConditionSchema)
      .max(MAX_KFACTORY_WORKFLOW_MACHINE_CONDITIONS),
    transitions: z
      .array(kfactoryWorkflowTransitionSchema)
      .max(MAX_KFACTORY_WORKFLOW_MACHINE_TRANSITIONS),
  })
  .strict();

export type KFactoryWorkflowMachine = z.infer<typeof kfactoryWorkflowMachineBaseSchema>;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => compareStrings(left, right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function conditionBindingKey(condition: KFactoryWorkflowCondition): string {
  return canonicalJson({ implementation: condition.implementation, bindings: condition.bindings });
}

function contextSelectorKey(selector: KFactoryWorkflowContextSelector): string {
  return canonicalJson(selector);
}

function addCustomIssue(ctx: z.RefinementCtx, path: PropertyKey[], message: string) {
  ctx.addIssue({ code: 'custom', path, message });
}

function canReachTerminal(
  start: string,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  terminal: ReadonlySet<string>
): boolean {
  if (terminal.has(start)) return true;
  const visited = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const next of adjacency.get(current) ?? []) {
      if (terminal.has(next)) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function validateKFactoryWorkflowMachine(value: KFactoryWorkflowMachine, ctx: z.RefinementCtx) {
  const states = new Set<string>();
  const stateIndexes = new Map<string, number>();
  value.states.forEach((state, index) => {
    if (states.has(state)) {
      addCustomIssue(ctx, ['states', index], `State names must be unique: ${state}`);
    }
    states.add(state);
    if (!stateIndexes.has(state)) stateIndexes.set(state, index);
  });

  if (!states.has(value.initial)) {
    addCustomIssue(ctx, ['initial'], 'Initial state must be a declared state');
  }

  const terminal = new Set<string>();
  value.terminal.forEach((state, index) => {
    if (terminal.has(state)) {
      addCustomIssue(ctx, ['terminal', index], `Terminal states must be unique: ${state}`);
    }
    if (!states.has(state)) {
      addCustomIssue(ctx, ['terminal', index], `Terminal state must be a declared state: ${state}`);
    }
    terminal.add(state);
  });

  const conditionIds = new Set<string>();
  const conditionBindings = new Map<string, number>();
  value.conditions.forEach((condition, index) => {
    if (conditionIds.has(condition.id)) {
      addCustomIssue(
        ctx,
        ['conditions', index, 'id'],
        `Condition IDs must be unique: ${condition.id}`
      );
    }
    conditionIds.add(condition.id);
    if (condition.implementation !== 'manual:assertion') {
      const bindingKey = conditionBindingKey(condition);
      if (conditionBindings.has(bindingKey)) {
        addCustomIssue(
          ctx,
          ['conditions', index],
          `Condition binding is duplicated or ambiguous: ${condition.implementation}`
        );
      }
      conditionBindings.set(bindingKey, index);
    }
  });

  const transitionIds = new Set<string>();
  const priorities = new Map<string, number>();
  const transitionBindings = new Set<string>();
  const adjacency = new Map<string, Set<string>>();

  value.transitions.forEach((transition, index) => {
    if (transitionIds.has(transition.id)) {
      addCustomIssue(
        ctx,
        ['transitions', index, 'id'],
        `Transition IDs must be unique: ${transition.id}`
      );
    }
    transitionIds.add(transition.id);

    if (!states.has(transition.from)) {
      addCustomIssue(
        ctx,
        ['transitions', index, 'from'],
        `Transition source must be a declared state: ${transition.from}`
      );
    }
    if (!states.has(transition.to)) {
      addCustomIssue(
        ctx,
        ['transitions', index, 'to'],
        `Transition target must be a declared state: ${transition.to}`
      );
    }

    const seenConditions = new Set<string>();
    transition.conditions.forEach((conditionId, conditionIndex) => {
      if (!conditionIds.has(conditionId)) {
        addCustomIssue(
          ctx,
          ['transitions', index, 'conditions', conditionIndex],
          `Transition references an unknown condition: ${conditionId}`
        );
      }
      if (seenConditions.has(conditionId)) {
        addCustomIssue(
          ctx,
          ['transitions', index, 'conditions', conditionIndex],
          `Transition condition bindings must be unique: ${conditionId}`
        );
      }
      seenConditions.add(conditionId);
    });

    const priorityKey = `${transition.from}\u0000${transition.priority}`;
    if (priorities.has(priorityKey)) {
      addCustomIssue(
        ctx,
        ['transitions', index, 'priority'],
        `Transition priorities must be unique per source state: ${transition.from}`
      );
    }
    priorities.set(priorityKey, index);

    const transitionBindingKey = `${transition.from}\u0000${transition.to}\u0000${[...seenConditions].sort(compareStrings).join('\u0000')}`;
    if (transitionBindings.has(transitionBindingKey)) {
      addCustomIssue(
        ctx,
        ['transitions', index],
        `Transition binding is duplicated or ambiguous: ${transition.id}`
      );
    }
    transitionBindings.add(transitionBindingKey);

    const targets = adjacency.get(transition.from) ?? new Set<string>();
    targets.add(transition.to);
    adjacency.set(transition.from, targets);
  });

  for (const state of states) {
    if (terminal.has(state)) continue;
    if (!canReachTerminal(state, adjacency, terminal)) {
      const index = stateIndexes.get(state) ?? 0;
      addCustomIssue(
        ctx,
        ['states', index],
        `State must be able to reach a terminal state: ${state}`
      );
    }
  }
}

export const kfactoryWorkflowMachineSchema = kfactoryWorkflowMachineBaseSchema.superRefine(
  validateKFactoryWorkflowMachine
);

const kfactoryWorkflowDefinitionBaseSchema = z
  .object({
    schemaVersion: z.literal(KFACTORY_WORKFLOW_SCHEMA_VERSION),
    decompositionStrategy: z.enum(KFACTORY_DECOMPOSITION_STRATEGIES),
    consumerChangePolicy: kfactoryConsumerChangePolicySchema,
    documentRoles: z.array(workflowNameSchema).max(MAX_KFACTORY_WORKFLOW_DOCUMENT_ROLES),
    contextSelectors: z
      .array(kfactoryWorkflowContextSelectorSchema)
      .max(MAX_KFACTORY_WORKFLOW_CONTEXT_SELECTORS),
    taskMachine: kfactoryWorkflowMachineSchema,
    unitMachine: kfactoryWorkflowMachineSchema,
  })
  .strict();

export type KFactoryWorkflowDefinition = z.infer<typeof kfactoryWorkflowDefinitionBaseSchema>;

function validateKFactoryWorkflowDefinition(
  value: KFactoryWorkflowDefinition,
  ctx: z.RefinementCtx
) {
  const roles = new Set<string>();
  value.documentRoles.forEach((role, index) => {
    if (roles.has(role)) {
      addCustomIssue(ctx, ['documentRoles', index], `Document roles must be unique: ${role}`);
    }
    roles.add(role);
  });

  const selectorKeys = new Map<string, number>();
  value.contextSelectors.forEach((selector, index) => {
    if (selector.selector === 'document_role' && !roles.has(selector.role)) {
      addCustomIssue(
        ctx,
        ['contextSelectors', index, 'role'],
        `Context selector references an undeclared document role: ${selector.role}`
      );
    }
    const key = contextSelectorKey(selector);
    if (selectorKeys.has(key)) {
      addCustomIssue(ctx, ['contextSelectors', index], 'Context selector bindings must be unique');
    }
    selectorKeys.set(key, index);
  });

  if (value.taskMachine.name === value.unitMachine.name) {
    addCustomIssue(ctx, ['unitMachine', 'name'], 'Task and unit machine names must be distinct');
  }

  const unitStates = new Set(value.unitMachine.states);
  for (const machineKey of ['taskMachine', 'unitMachine'] as const) {
    value[machineKey].conditions.forEach((condition, index) => {
      if (
        (condition.implementation === 'builtin:document_role' ||
          condition.implementation === 'builtin:artifact_accepted') &&
        !roles.has(condition.bindings.role)
      ) {
        addCustomIssue(
          ctx,
          [machineKey, 'conditions', index, 'bindings', 'role'],
          `Condition references an undeclared document role: ${condition.bindings.role}`
        );
      }
      if (
        condition.implementation === 'builtin:work_item_state' &&
        !unitStates.has(condition.bindings.state)
      ) {
        addCustomIssue(
          ctx,
          [machineKey, 'conditions', index, 'bindings', 'state'],
          `Condition references an undeclared unit state: ${condition.bindings.state}`
        );
      }
    });
  }

  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  if (bytes > MAX_KFACTORY_WORKFLOW_BYTES) {
    addCustomIssue(
      ctx,
      [],
      `Workflow definition must be at most ${MAX_KFACTORY_WORKFLOW_BYTES} bytes`
    );
  }
}

export const kfactoryWorkflowDefinitionSchema = kfactoryWorkflowDefinitionBaseSchema.superRefine(
  validateKFactoryWorkflowDefinition
);

const RAW_DEFAULT_KFACTORY_WORKFLOW_DEFINITION: KFactoryWorkflowDefinition = {
  schemaVersion: KFACTORY_WORKFLOW_SCHEMA_VERSION,
  decompositionStrategy: 'single_unit',
  consumerChangePolicy: 'notify',
  documentRoles: [],
  contextSelectors: [],
  taskMachine: {
    name: 'default-task',
    version: 1,
    states: ['open', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [],
    transitions: [
      {
        id: 'complete',
        from: 'open',
        to: 'done',
        conditions: [],
        priority: 1,
      },
    ],
  },
  unitMachine: {
    name: 'default-unit',
    version: 1,
    states: ['pending', 'in-progress', 'done'],
    initial: 'pending',
    terminal: ['done'],
    conditions: [],
    transitions: [
      {
        id: 'start',
        from: 'pending',
        to: 'in-progress',
        conditions: [],
        priority: 1,
      },
      {
        id: 'complete',
        from: 'in-progress',
        to: 'done',
        conditions: [],
        priority: 1,
      },
    ],
  },
};

function canonicalizeCondition(condition: KFactoryWorkflowCondition): KFactoryWorkflowCondition {
  switch (condition.implementation) {
    case 'manual:assertion':
      return { id: condition.id, implementation: condition.implementation, bindings: {} };
    case 'builtin:document_role':
      return {
        id: condition.id,
        implementation: condition.implementation,
        bindings: { role: condition.bindings.role },
      };
    case 'builtin:handoff_present':
      return {
        id: condition.id,
        implementation: condition.implementation,
        bindings: { kind: condition.bindings.kind },
      };
    case 'builtin:artifact_accepted':
      return {
        id: condition.id,
        implementation: condition.implementation,
        bindings: { role: condition.bindings.role },
      };
    case 'builtin:work_item_state':
      return {
        id: condition.id,
        implementation: condition.implementation,
        bindings: { state: condition.bindings.state },
      };
    default: {
      const unreachable: never = condition;
      throw new Error(`Unsupported KFactory workflow condition: ${JSON.stringify(unreachable)}`);
    }
  }
}

function canonicalizeContextSelector(
  selector: KFactoryWorkflowContextSelector
): KFactoryWorkflowContextSelector {
  switch (selector.selector) {
    case 'document_role':
      return { selector: selector.selector, role: selector.role };
    case 'handoff_kind':
      return { selector: selector.selector, kind: selector.kind };
    default:
      return { selector: selector.selector };
  }
}

function canonicalizeMachine(machine: KFactoryWorkflowMachine): KFactoryWorkflowMachine {
  return {
    name: machine.name,
    version: machine.version,
    states: [...machine.states],
    initial: machine.initial,
    terminal: [...machine.terminal],
    conditions: machine.conditions.map(canonicalizeCondition),
    transitions: machine.transitions.map(transition => ({
      id: transition.id,
      from: transition.from,
      to: transition.to,
      conditions: [...transition.conditions],
      priority: transition.priority,
    })),
  };
}

export function canonicalizeKFactoryWorkflowDefinition(
  workflow: KFactoryWorkflowDefinition
): KFactoryWorkflowDefinition {
  return {
    schemaVersion: KFACTORY_WORKFLOW_SCHEMA_VERSION,
    decompositionStrategy: workflow.decompositionStrategy,
    consumerChangePolicy: workflow.consumerChangePolicy,
    documentRoles: [...workflow.documentRoles],
    contextSelectors: workflow.contextSelectors.map(canonicalizeContextSelector),
    taskMachine: canonicalizeMachine(workflow.taskMachine),
    unitMachine: canonicalizeMachine(workflow.unitMachine),
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

export const DEFAULT_KFACTORY_WORKFLOW_DEFINITION = deepFreeze(
  canonicalizeKFactoryWorkflowDefinition(RAW_DEFAULT_KFACTORY_WORKFLOW_DEFINITION)
);

export function resolveKFactoryWorkflowDefinition(
  workflow: KFactoryWorkflowDefinition | null | undefined
): KFactoryWorkflowDefinition {
  return workflow ?? DEFAULT_KFACTORY_WORKFLOW_DEFINITION;
}

export { workflowNameSchema as kfactoryWorkflowNameSchema };

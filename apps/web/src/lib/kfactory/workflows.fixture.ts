import type { KFactoryWorkflowDefinition } from './workflows';

export const quickFixWorkflow: KFactoryWorkflowDefinition = {
  schemaVersion: 1,
  decompositionStrategy: 'single_unit',
  consumerChangePolicy: 'notify',
  documentRoles: [],
  contextSelectors: [],
  taskMachine: {
    name: 'quick-task',
    version: 1,
    states: ['open', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [],
    transitions: [{ id: 'complete', from: 'open', to: 'done', conditions: [], priority: 1 }],
  },
  unitMachine: {
    name: 'quick-unit',
    version: 1,
    states: ['todo', 'done'],
    initial: 'todo',
    terminal: ['done'],
    conditions: [],
    transitions: [{ id: 'complete', from: 'todo', to: 'done', conditions: [], priority: 1 }],
  },
};

export const prdDrivenWorkflow: KFactoryWorkflowDefinition = {
  schemaVersion: 1,
  decompositionStrategy: 'milestone_groups',
  consumerChangePolicy: 'revalidate',
  documentRoles: ['prd', 'contract', 'validation-note'],
  contextSelectors: [
    { selector: 'document_role', role: 'prd' },
    { selector: 'document_role', role: 'contract' },
    { selector: 'prerequisite_handoff_summary' },
  ],
  taskMachine: {
    name: 'prd-task',
    version: 1,
    states: ['open', 'planned', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [
      {
        id: 'prd-present',
        implementation: 'builtin:document_role',
        bindings: { role: 'prd' },
      },
      {
        id: 'units-done',
        implementation: 'builtin:work_item_state',
        bindings: { state: 'done' },
      },
    ],
    transitions: [
      { id: 'plan', from: 'open', to: 'planned', conditions: ['prd-present'], priority: 1 },
      { id: 'complete', from: 'planned', to: 'done', conditions: ['units-done'], priority: 1 },
    ],
  },
  unitMachine: {
    name: 'prd-unit',
    version: 1,
    states: ['draft', 'implementing', 'validating', 'done'],
    initial: 'draft',
    terminal: ['done'],
    conditions: [
      {
        id: 'prd-present',
        implementation: 'builtin:document_role',
        bindings: { role: 'prd' },
      },
      {
        id: 'contract-accepted',
        implementation: 'builtin:artifact_accepted',
        bindings: { role: 'contract' },
      },
      {
        id: 'handoff-ready',
        implementation: 'builtin:handoff_present',
        bindings: { kind: 'intermediate' },
      },
      {
        id: 'validation-note-present',
        implementation: 'builtin:document_role',
        bindings: { role: 'validation-note' },
      },
    ],
    transitions: [
      {
        id: 'submit-plan',
        from: 'draft',
        to: 'implementing',
        conditions: ['prd-present'],
        priority: 1,
      },
      {
        id: 'validate',
        from: 'implementing',
        to: 'validating',
        conditions: ['contract-accepted', 'handoff-ready'],
        priority: 1,
      },
      {
        id: 'finish',
        from: 'validating',
        to: 'done',
        conditions: ['validation-note-present'],
        priority: 1,
      },
    ],
  },
};

export const maximumSafeParallelWorkflow: KFactoryWorkflowDefinition = {
  schemaVersion: 1,
  decompositionStrategy: 'parallel_branches',
  consumerChangePolicy: 'revalidate',
  documentRoles: ['contract', 'validation-note'],
  contextSelectors: [
    { selector: 'document_role', role: 'contract' },
    { selector: 'handoff_kind', kind: 'final' },
    { selector: 'prerequisite_handoff_summary' },
    { selector: 'unread_messages' },
  ],
  taskMachine: {
    name: 'parallel-task',
    version: 1,
    states: ['open', 'active', 'done'],
    initial: 'open',
    terminal: ['done'],
    conditions: [
      {
        id: 'contract-accepted',
        implementation: 'builtin:artifact_accepted',
        bindings: { role: 'contract' },
      },
      {
        id: 'units-done',
        implementation: 'builtin:work_item_state',
        bindings: { state: 'done' },
      },
    ],
    transitions: [
      {
        id: 'activate',
        from: 'open',
        to: 'active',
        conditions: ['contract-accepted'],
        priority: 1,
      },
      { id: 'complete', from: 'active', to: 'done', conditions: ['units-done'], priority: 1 },
    ],
  },
  unitMachine: {
    name: 'parallel-unit',
    version: 1,
    states: ['planned', 'implementing', 'validating', 'done'],
    initial: 'planned',
    terminal: ['done'],
    conditions: [
      {
        id: 'contract-accepted',
        implementation: 'builtin:artifact_accepted',
        bindings: { role: 'contract' },
      },
      {
        id: 'producer-complete',
        implementation: 'builtin:work_item_state',
        bindings: { state: 'done' },
      },
      {
        id: 'deployment-asserted',
        implementation: 'manual:assertion',
        bindings: {},
      },
      {
        id: 'validation-note-present',
        implementation: 'builtin:document_role',
        bindings: { role: 'validation-note' },
      },
    ],
    transitions: [
      {
        id: 'start-consumer',
        from: 'planned',
        to: 'implementing',
        conditions: ['contract-accepted'],
        priority: 1,
      },
      {
        id: 'start-validation',
        from: 'implementing',
        to: 'validating',
        conditions: ['deployment-asserted', 'producer-complete'],
        priority: 1,
      },
      {
        id: 'complete',
        from: 'validating',
        to: 'done',
        conditions: ['validation-note-present'],
        priority: 1,
      },
    ],
  },
};

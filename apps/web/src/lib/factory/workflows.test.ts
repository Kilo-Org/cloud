import {
  canonicalizeFactoryWorkflowDefinition,
  DEFAULT_FACTORY_WORKFLOW_DEFINITION,
  factoryWorkflowDefinitionSchema,
  MAX_FACTORY_WORKFLOW_BYTES,
  resolveFactoryWorkflowDefinition,
  type FactoryWorkflowDefinition,
} from './workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from './workflows.fixture';

function cloneWorkflow<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parse(value: unknown) {
  return factoryWorkflowDefinitionSchema.safeParse(value);
}

function addExtraKey(target: object, key: string, value: unknown) {
  (target as Record<string, unknown>)[key] = value;
}

describe('Factory workflow definitions', () => {
  it('validates and freezes the fixed legacy default', () => {
    expect(parse(DEFAULT_FACTORY_WORKFLOW_DEFINITION).success).toBe(true);
    expect(
      canonicalizeFactoryWorkflowDefinition(
        factoryWorkflowDefinitionSchema.parse(DEFAULT_FACTORY_WORKFLOW_DEFINITION)
      )
    ).toEqual(DEFAULT_FACTORY_WORKFLOW_DEFINITION);
    expect(Object.isFrozen(DEFAULT_FACTORY_WORKFLOW_DEFINITION)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FACTORY_WORKFLOW_DEFINITION.unitMachine.transitions)).toBe(true);
    expect(resolveFactoryWorkflowDefinition(null)).toBe(DEFAULT_FACTORY_WORKFLOW_DEFINITION);
    expect(resolveFactoryWorkflowDefinition(undefined)).toBe(DEFAULT_FACTORY_WORKFLOW_DEFINITION);
  });

  it('round-trips quick-fix, PRD-driven and maximum-safe-parallel definitions', () => {
    for (const workflow of [
      quickFixWorkflow,
      prdDrivenWorkflow,
      maximumSafeParallelWorkflow,
    ] as const) {
      const parsed = factoryWorkflowDefinitionSchema.parse(workflow);
      expect(parsed).toEqual(workflow);
      expect(canonicalizeFactoryWorkflowDefinition(parsed)).toEqual(workflow);
      expect(factoryWorkflowDefinitionSchema.parse(parsed)).toEqual(workflow);
    }
  });

  it('normalizes object key order without reordering authored arrays', () => {
    const workflow = cloneWorkflow(prdDrivenWorkflow);
    const reordered = {
      unitMachine: workflow.unitMachine,
      taskMachine: workflow.taskMachine,
      contextSelectors: workflow.contextSelectors,
      documentRoles: workflow.documentRoles,
      consumerChangePolicy: workflow.consumerChangePolicy,
      decompositionStrategy: workflow.decompositionStrategy,
      schemaVersion: workflow.schemaVersion,
    };
    const canonical = canonicalizeFactoryWorkflowDefinition(
      factoryWorkflowDefinitionSchema.parse(reordered)
    );
    expect(JSON.stringify(canonical)).toBe(JSON.stringify(workflow));
  });

  it('rejects invalid workflow, machine, state, condition and role names', () => {
    const invalidNames = [
      '',
      'Uppercase',
      'has space',
      'under_score',
      '-leading',
      'a'.repeat(65),
      'a/b',
    ];
    for (const name of invalidNames) {
      const machineName = cloneWorkflow(quickFixWorkflow);
      machineName.taskMachine.name = name;
      expect(parse(machineName).success).toBe(false);

      const stateName = cloneWorkflow(quickFixWorkflow);
      stateName.unitMachine.states[0] = name;
      stateName.unitMachine.initial = name;
      expect(parse(stateName).success).toBe(false);

      const conditionId = cloneWorkflow(maximumSafeParallelWorkflow);
      conditionId.unitMachine.conditions[0].id = name;
      conditionId.unitMachine.transitions[0].conditions[0] = name;
      expect(parse(conditionId).success).toBe(false);

      const roleName = cloneWorkflow(prdDrivenWorkflow);
      roleName.documentRoles[0] = name;
      expect(parse(roleName).success).toBe(false);
    }
  });

  it('rejects duplicate and ambiguous document roles, selectors and conditions', () => {
    const duplicateRoles = cloneWorkflow(prdDrivenWorkflow);
    duplicateRoles.documentRoles.push('prd');
    expect(parse(duplicateRoles).success).toBe(false);

    const duplicateSelector = cloneWorkflow(prdDrivenWorkflow);
    duplicateSelector.contextSelectors.push({ selector: 'document_role', role: 'prd' });
    expect(parse(duplicateSelector).success).toBe(false);

    const undeclaredSelectorRole = cloneWorkflow(prdDrivenWorkflow);
    undeclaredSelectorRole.contextSelectors = [{ selector: 'document_role', role: 'missing' }];
    expect(parse(undeclaredSelectorRole).success).toBe(false);

    const duplicateConditionIds = cloneWorkflow(prdDrivenWorkflow);
    duplicateConditionIds.unitMachine.conditions[1].id = 'prd-present';
    expect(parse(duplicateConditionIds).success).toBe(false);

    const ambiguousConditionBinding = cloneWorkflow(prdDrivenWorkflow);
    ambiguousConditionBinding.unitMachine.conditions[1] = {
      id: 'prd-present-again',
      implementation: 'builtin:document_role',
      bindings: { role: 'prd' },
    };
    expect(parse(ambiguousConditionBinding).success).toBe(false);

    const undeclaredConditionRole = cloneWorkflow(prdDrivenWorkflow);
    undeclaredConditionRole.unitMachine.conditions[0] = {
      id: 'prd-present',
      implementation: 'builtin:document_role',
      bindings: { role: 'missing' },
    };
    expect(parse(undeclaredConditionRole).success).toBe(false);

    const undeclaredArtifactRole = cloneWorkflow(prdDrivenWorkflow);
    undeclaredArtifactRole.taskMachine.conditions[0] = {
      id: 'prd-present',
      implementation: 'builtin:artifact_accepted',
      bindings: { role: 'missing' },
    };
    expect(parse(undeclaredArtifactRole).success).toBe(false);
  });

  it('rejects duplicate states, terminals, transition references, priorities and bindings', () => {
    const duplicateStates = cloneWorkflow(prdDrivenWorkflow);
    duplicateStates.unitMachine.states.push('draft');
    expect(parse(duplicateStates).success).toBe(false);

    const duplicateTerminal = cloneWorkflow(prdDrivenWorkflow);
    duplicateTerminal.taskMachine.terminal.push('done');
    expect(parse(duplicateTerminal).success).toBe(false);

    const undeclaredInitial = cloneWorkflow(prdDrivenWorkflow);
    undeclaredInitial.taskMachine.initial = 'missing';
    expect(parse(undeclaredInitial).success).toBe(false);

    const undeclaredTerminal = cloneWorkflow(prdDrivenWorkflow);
    undeclaredTerminal.taskMachine.terminal = ['missing'];
    expect(parse(undeclaredTerminal).success).toBe(false);

    const emptyTerminal = cloneWorkflow(prdDrivenWorkflow);
    emptyTerminal.taskMachine.terminal = [];
    expect(parse(emptyTerminal).success).toBe(false);

    const unknownTransitionState = cloneWorkflow(prdDrivenWorkflow);
    unknownTransitionState.taskMachine.transitions[0].to = 'missing';
    expect(parse(unknownTransitionState).success).toBe(false);

    const unknownTransitionCondition = cloneWorkflow(prdDrivenWorkflow);
    unknownTransitionCondition.taskMachine.transitions[0].conditions = ['missing'];
    expect(parse(unknownTransitionCondition).success).toBe(false);

    const duplicateTransitionCondition = cloneWorkflow(prdDrivenWorkflow);
    duplicateTransitionCondition.taskMachine.transitions[0].conditions = [
      'prd-present',
      'prd-present',
    ];
    expect(parse(duplicateTransitionCondition).success).toBe(false);

    const duplicateTransitionId = cloneWorkflow(prdDrivenWorkflow);
    duplicateTransitionId.taskMachine.transitions[1].id = 'plan';
    expect(parse(duplicateTransitionId).success).toBe(false);

    const duplicatePriority = cloneWorkflow(prdDrivenWorkflow);
    duplicatePriority.taskMachine.transitions[1].from = 'open';
    duplicatePriority.taskMachine.transitions[1].priority = 1;
    expect(parse(duplicatePriority).success).toBe(false);

    const validSharedPriority = cloneWorkflow(prdDrivenWorkflow);
    validSharedPriority.unitMachine.transitions[1].priority = 1;
    validSharedPriority.unitMachine.transitions[2].priority = 1;
    expect(parse(validSharedPriority).success).toBe(true);

    const duplicateTransitionBinding = cloneWorkflow(quickFixWorkflow);
    duplicateTransitionBinding.unitMachine.transitions.push({
      id: 'complete-again',
      from: 'todo',
      to: 'done',
      conditions: [],
      priority: 2,
    });
    expect(parse(duplicateTransitionBinding).success).toBe(false);

    const undeclaredUnitState = cloneWorkflow(prdDrivenWorkflow);
    undeclaredUnitState.taskMachine.conditions[1] = {
      id: 'units-done',
      implementation: 'builtin:work_item_state',
      bindings: { state: 'missing' },
    };
    expect(parse(undeclaredUnitState).success).toBe(false);

    const sameMachineNames = cloneWorkflow(prdDrivenWorkflow);
    sameMachineNames.unitMachine.name = sameMachineNames.taskMachine.name;
    expect(parse(sameMachineNames).success).toBe(false);

    const invalidVersion = cloneWorkflow(quickFixWorkflow);
    invalidVersion.taskMachine.version = 0;
    expect(parse(invalidVersion).success).toBe(false);

    const invalidPriority = cloneWorkflow(quickFixWorkflow);
    invalidPriority.taskMachine.transitions[0].priority = 0;
    expect(parse(invalidPriority).success).toBe(false);

    const invalidHandoffKind = cloneWorkflow(prdDrivenWorkflow);
    invalidHandoffKind.unitMachine.conditions[2] = {
      id: 'handoff-ready',
      implementation: 'builtin:handoff_present',
      bindings: { kind: 'final' },
    };
    expect(parse(invalidHandoffKind).success).toBe(true);
    (invalidHandoffKind.unitMachine.conditions[2].bindings as { kind: string }).kind = 'other';
    expect(parse(invalidHandoffKind).success).toBe(false);
  });

  it('rejects states that cannot reach a terminal state', () => {
    const unreachable = cloneWorkflow(prdDrivenWorkflow);
    unreachable.unitMachine.states = ['draft', 'implementing', 'validating', 'done', 'stuck'];
    expect(parse(unreachable).success).toBe(false);

    const cycle = cloneWorkflow(quickFixWorkflow);
    cycle.unitMachine.states = ['todo', 'waiting', 'done'];
    cycle.unitMachine.initial = 'todo';
    cycle.unitMachine.transitions = [
      { id: 'wait', from: 'todo', to: 'waiting', conditions: [], priority: 1 },
      { id: 'loop', from: 'waiting', to: 'todo', conditions: [], priority: 1 },
    ];
    expect(parse(cycle).success).toBe(false);
  });

  it('rejects arbitrary code, permission fields and attempted safety overrides', () => {
    const topLevelAttempts: Array<[string, unknown]> = [
      ['permissions', { grant: ['admin'] }],
      ['privileges', ['deploy']],
      ['safetyOverrides', { requireApproval: false }],
      ['allowUnsafe', true],
      ['model', 'unsafe-model'],
      ['command', 'rm -rf /'],
      ['maxConcurrentUnits', 100],
      ['autoMerge', true],
      ['toolAccess', ['shell']],
    ];
    for (const [key, value] of topLevelAttempts) {
      const attempt = cloneWorkflow(prdDrivenWorkflow);
      addExtraKey(attempt, key, value);
      expect(parse(attempt).success).toBe(false);
    }

    const machineAttempt = cloneWorkflow(quickFixWorkflow);
    addExtraKey(machineAttempt.taskMachine, 'sandbox', { network: 'open' });
    expect(parse(machineAttempt).success).toBe(false);

    const transitionAttempt = cloneWorkflow(quickFixWorkflow);
    addExtraKey(transitionAttempt.unitMachine.transitions[0], 'command', 'echo owned');
    expect(parse(transitionAttempt).success).toBe(false);

    const conditionAttempt = cloneWorkflow(prdDrivenWorkflow);
    addExtraKey(conditionAttempt.unitMachine.conditions[0].bindings, 'allow', true);
    expect(parse(conditionAttempt).success).toBe(false);

    const selectorAttempt = cloneWorkflow(prdDrivenWorkflow);
    addExtraKey(selectorAttempt.contextSelectors[2], 'unrestricted', true);
    expect(parse(selectorAttempt).success).toBe(false);

    const manualAssertionAttempt = cloneWorkflow(maximumSafeParallelWorkflow);
    addExtraKey(
      manualAssertionAttempt.unitMachine.conditions[2].bindings as object,
      'bypass',
      true
    );
    expect(parse(manualAssertionAttempt).success).toBe(false);
  });

  it('rejects unsupported schema versions, strategies, policies and selectors', () => {
    const wrongSchema = cloneWorkflow(quickFixWorkflow) as unknown as Record<string, unknown>;
    wrongSchema.schemaVersion = 2;
    expect(parse(wrongSchema).success).toBe(false);

    const wrongStrategy = cloneWorkflow(quickFixWorkflow) as unknown as Record<string, unknown>;
    wrongStrategy.decompositionStrategy = 'arbitrary';
    expect(parse(wrongStrategy).success).toBe(false);

    const wrongPolicy = cloneWorkflow(quickFixWorkflow) as unknown as Record<string, unknown>;
    wrongPolicy.consumerChangePolicy = 'ignore';
    expect(parse(wrongPolicy).success).toBe(false);

    const wrongSelector = cloneWorkflow(quickFixWorkflow) as unknown as {
      contextSelectors: unknown[];
    };
    wrongSelector.contextSelectors = [{ selector: 'execute' }];
    expect(parse(wrongSelector).success).toBe(false);
  });

  it('enforces count and byte limits', () => {
    const tooManyRoles = cloneWorkflow(prdDrivenWorkflow);
    tooManyRoles.documentRoles = Array.from({ length: 33 }, (_, index) => `role-${index}`);
    expect(parse(tooManyRoles).success).toBe(false);

    const tooManySelectors = cloneWorkflow(quickFixWorkflow);
    tooManySelectors.contextSelectors = Array.from({ length: 33 }, () => ({
      selector: 'unread_messages' as const,
    }));
    expect(parse(tooManySelectors).success).toBe(false);

    const tooManyStates = cloneWorkflow(quickFixWorkflow);
    tooManyStates.unitMachine.states = Array.from({ length: 65 }, (_, index) => `state-${index}`);
    expect(parse(tooManyStates).success).toBe(false);

    const tooManyConditions = cloneWorkflow(quickFixWorkflow);
    tooManyConditions.taskMachine.conditions = Array.from({ length: 65 }, (_, index) => ({
      id: `assertion-${index}`,
      implementation: 'manual:assertion' as const,
      bindings: {},
    }));
    expect(parse(tooManyConditions).success).toBe(false);

    const tooManyTransitions = cloneWorkflow(quickFixWorkflow);
    tooManyTransitions.taskMachine.transitions = Array.from({ length: 129 }, (_, index) => ({
      id: `transition-${index}`,
      from: 'open',
      to: 'done',
      conditions: [],
      priority: index + 1,
    }));
    expect(parse(tooManyTransitions).success).toBe(false);

    const oversized = cloneWorkflow(quickFixWorkflow);
    const conditionCount = 64;
    const transitionCount = 64;
    const oversizedConditions: FactoryWorkflowDefinition['taskMachine']['conditions'] = Array.from(
      { length: conditionCount },
      (_, index) => ({
        id: `assertion-${String(index).padStart(2, '0')}-${'x'.repeat(40)}`,
        implementation: 'manual:assertion' as const,
        bindings: {},
      })
    );
    oversized.taskMachine.conditions = oversizedConditions;
    oversized.taskMachine.states = ['open', 'done'];
    oversized.taskMachine.transitions = Array.from({ length: transitionCount }, (_, index) => ({
      id: `transition-${index}`,
      from: index % 2 === 0 ? 'open' : 'done',
      to: index % 2 === 0 ? 'done' : 'open',
      conditions: oversizedConditions
        .filter((_, conditionIndex) => conditionIndex !== index)
        .map(condition => condition.id),
      priority: Math.floor(index / 2) + 1,
    }));
    expect(JSON.stringify(oversized).length).toBeGreaterThan(MAX_FACTORY_WORKFLOW_BYTES);
    expect(parse(oversized).success).toBe(false);
  });
});

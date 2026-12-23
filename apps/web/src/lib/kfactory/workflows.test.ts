import {
  canonicalizeKFactoryWorkflowDefinition,
  DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
  kfactoryWorkflowDefinitionSchema,
  MAX_KFACTORY_WORKFLOW_BYTES,
  MAX_KFACTORY_WORKFLOW_MACHINE_VERSION,
  MAX_KFACTORY_WORKFLOW_TRANSITION_PRIORITY,
  resolveKFactoryWorkflowDefinition,
  type KFactoryWorkflowDefinition,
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
  return kfactoryWorkflowDefinitionSchema.safeParse(value);
}

function addExtraKey(target: object, key: string, value: unknown) {
  (target as Record<string, unknown>)[key] = value;
}

function expectIssuePaths(value: unknown, expectedPaths: readonly string[]) {
  const result = parse(value);
  expect(result.success).toBe(false);
  if (result.success) return;
  const paths = new Set(result.error.issues.map(issue => issue.path.map(String).join('.')));
  expect(paths).toEqual(new Set(expectedPaths));
}

describe('KFactory workflow definitions', () => {
  it('validates and freezes the fixed legacy default', () => {
    expect(parse(DEFAULT_KFACTORY_WORKFLOW_DEFINITION).success).toBe(true);
    expect(
      canonicalizeKFactoryWorkflowDefinition(
        kfactoryWorkflowDefinitionSchema.parse(DEFAULT_KFACTORY_WORKFLOW_DEFINITION)
      )
    ).toEqual(DEFAULT_KFACTORY_WORKFLOW_DEFINITION);
    expect(Object.isFrozen(DEFAULT_KFACTORY_WORKFLOW_DEFINITION)).toBe(true);
    expect(Object.isFrozen(DEFAULT_KFACTORY_WORKFLOW_DEFINITION.unitMachine.transitions)).toBe(
      true
    );
    expect(resolveKFactoryWorkflowDefinition(null)).toBe(DEFAULT_KFACTORY_WORKFLOW_DEFINITION);
    expect(resolveKFactoryWorkflowDefinition(undefined)).toBe(DEFAULT_KFACTORY_WORKFLOW_DEFINITION);
  });

  it('round-trips quick-fix, PRD-driven and maximum-safe-parallel definitions', () => {
    for (const workflow of [
      quickFixWorkflow,
      prdDrivenWorkflow,
      maximumSafeParallelWorkflow,
    ] as const) {
      const parsed = kfactoryWorkflowDefinitionSchema.parse(workflow);
      expect(parsed).toEqual(workflow);
      expect(canonicalizeKFactoryWorkflowDefinition(parsed)).toEqual(workflow);
      expect(kfactoryWorkflowDefinitionSchema.parse(parsed)).toEqual(workflow);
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
    const canonical = canonicalizeKFactoryWorkflowDefinition(
      kfactoryWorkflowDefinitionSchema.parse(reordered)
    );
    expect(JSON.stringify(canonical)).toBe(JSON.stringify(workflow));
  });

  it('canonicalizes nested keys, clones defensively and preserves authored order', () => {
    const authored: KFactoryWorkflowDefinition = {
      schemaVersion: 1,
      decompositionStrategy: 'parallel_branches',
      consumerChangePolicy: 'revalidate',
      documentRoles: ['role-b', 'role-a'],
      contextSelectors: [
        { selector: 'document_role', role: 'role-b' },
        { selector: 'handoff_kind', kind: 'final' },
        { selector: 'document_role', role: 'role-a' },
        { selector: 'unread_messages' },
        { selector: 'prerequisite_handoff_summary' },
      ],
      taskMachine: {
        name: 'ordering-task',
        version: 1,
        states: ['z-open', 'a-mid', 'm-done'],
        initial: 'z-open',
        terminal: ['m-done'],
        conditions: [
          { id: 'z-assertion', implementation: 'manual:assertion', bindings: {} },
          {
            id: 'a-role',
            implementation: 'builtin:document_role',
            bindings: { role: 'role-b' },
          },
          {
            id: 'm-handoff',
            implementation: 'builtin:handoff_present',
            bindings: { kind: 'final' },
          },
          {
            id: 'y-artifact',
            implementation: 'builtin:artifact_accepted',
            bindings: { role: 'role-a' },
          },
          {
            id: 'b-state',
            implementation: 'builtin:work_item_state',
            bindings: { state: 'm-unit' },
          },
        ],
        transitions: [
          {
            id: 'z-plan',
            from: 'z-open',
            to: 'a-mid',
            conditions: ['y-artifact', 'b-state', 'z-assertion'],
            priority: 2,
          },
          {
            id: 'a-finish',
            from: 'a-mid',
            to: 'm-done',
            conditions: ['m-handoff', 'a-role'],
            priority: 1,
          },
        ],
      },
      unitMachine: {
        name: 'ordering-unit',
        version: 1,
        states: ['z-unit', 'a-unit', 'm-unit'],
        initial: 'z-unit',
        terminal: ['m-unit', 'a-unit'],
        conditions: [{ id: 'z-unit-ready', implementation: 'manual:assertion', bindings: {} }],
        transitions: [
          {
            id: 'z-unit-start',
            from: 'z-unit',
            to: 'a-unit',
            conditions: ['z-unit-ready'],
            priority: 1,
          },
          { id: 'a-unit-finish', from: 'a-unit', to: 'm-unit', conditions: [], priority: 1 },
        ],
      },
    };

    const reverseKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reverseKeys);
      if (value !== null && typeof value === 'object') {
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(value).reverse()) {
          result[key] = reverseKeys((value as Record<string, unknown>)[key]);
        }
        return result;
      }
      return value;
    };

    const expected = JSON.stringify(authored);
    const canonical = canonicalizeKFactoryWorkflowDefinition(authored);
    const canonicalFromReversedKeys = canonicalizeKFactoryWorkflowDefinition(
      reverseKeys(authored) as KFactoryWorkflowDefinition
    );
    expect(JSON.stringify(canonical)).toBe(expected);
    expect(JSON.stringify(canonicalFromReversedKeys)).toBe(expected);
    expect(Object.keys(canonical)).toEqual([
      'schemaVersion',
      'decompositionStrategy',
      'consumerChangePolicy',
      'documentRoles',
      'contextSelectors',
      'taskMachine',
      'unitMachine',
    ]);
    expect(Object.keys(canonical.taskMachine)).toEqual([
      'name',
      'version',
      'states',
      'initial',
      'terminal',
      'conditions',
      'transitions',
    ]);
    expect(JSON.stringify(canonical.contextSelectors[0])).toBe(
      '{"selector":"document_role","role":"role-b"}'
    );
    expect(JSON.stringify(canonical.contextSelectors[1])).toBe(
      '{"selector":"handoff_kind","kind":"final"}'
    );
    expect(JSON.stringify(canonical.taskMachine.conditions[1])).toBe(
      '{"id":"a-role","implementation":"builtin:document_role","bindings":{"role":"role-b"}}'
    );
    expect(JSON.stringify(canonical.taskMachine.transitions[0])).toBe(
      '{"id":"z-plan","from":"z-open","to":"a-mid","conditions":["y-artifact","b-state","z-assertion"],"priority":2}'
    );

    expect(canonical.documentRoles).toEqual(['role-b', 'role-a']);
    expect(canonical.contextSelectors).toEqual(authored.contextSelectors);
    expect(canonical.taskMachine.states).toEqual(['z-open', 'a-mid', 'm-done']);
    expect(canonical.taskMachine.terminal).toEqual(['m-done']);
    expect(canonical.taskMachine.conditions.map(condition => condition.id)).toEqual([
      'z-assertion',
      'a-role',
      'm-handoff',
      'y-artifact',
      'b-state',
    ]);
    expect(canonical.taskMachine.transitions.map(transition => transition.id)).toEqual([
      'z-plan',
      'a-finish',
    ]);
    expect(canonical.taskMachine.transitions.map(transition => transition.conditions)).toEqual([
      ['y-artifact', 'b-state', 'z-assertion'],
      ['m-handoff', 'a-role'],
    ]);
    expect(canonical.unitMachine.states).toEqual(['z-unit', 'a-unit', 'm-unit']);
    expect(canonical.unitMachine.terminal).toEqual(['m-unit', 'a-unit']);

    const mutateWorkflow = (workflow: KFactoryWorkflowDefinition) => {
      workflow.documentRoles.push('extra-role');
      workflow.contextSelectors.push({ selector: 'unread_messages' });
      const selector = workflow.contextSelectors[0];
      if (selector.selector === 'document_role') selector.role = 'mutated-role';
      workflow.taskMachine.states.push('extra-state');
      workflow.taskMachine.terminal.push('extra-terminal');
      workflow.taskMachine.conditions.push({
        id: 'extra-condition',
        implementation: 'manual:assertion',
        bindings: {},
      });
      const roleCondition = workflow.taskMachine.conditions.find(
        condition => condition.implementation === 'builtin:document_role'
      );
      if (roleCondition && roleCondition.implementation === 'builtin:document_role') {
        roleCondition.bindings.role = 'mutated-role';
      }
      workflow.taskMachine.transitions[0].conditions.push('extra-condition');
      workflow.taskMachine.transitions.push({
        id: 'extra-transition',
        from: 'z-open',
        to: 'm-done',
        conditions: [],
        priority: 3,
      });
      workflow.unitMachine.conditions[0].id = 'mutated-unit-condition';
      workflow.unitMachine.transitions[0].conditions.push('extra-condition');
    };

    const input = cloneWorkflow(authored);
    const cloned = canonicalizeKFactoryWorkflowDefinition(input);
    mutateWorkflow(input);
    expect(JSON.stringify(cloned)).toBe(expected);

    const outputInput = cloneWorkflow(authored);
    const inputSnapshot = JSON.stringify(outputInput);
    const output = canonicalizeKFactoryWorkflowDefinition(outputInput);
    mutateWorkflow(output);
    expect(JSON.stringify(outputInput)).toBe(inputSnapshot);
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
      expectIssuePaths(machineName, ['taskMachine.name']);

      const stateName = cloneWorkflow(quickFixWorkflow);
      stateName.unitMachine.states[0] = name;
      stateName.unitMachine.initial = name;
      for (const transition of stateName.unitMachine.transitions) {
        if (transition.from === 'todo') transition.from = name;
      }
      expectIssuePaths(stateName, [
        'unitMachine.states.0',
        'unitMachine.initial',
        'unitMachine.transitions.0.from',
      ]);

      const conditionId = cloneWorkflow(maximumSafeParallelWorkflow);
      conditionId.unitMachine.conditions[0].id = name;
      conditionId.unitMachine.transitions[0].conditions[0] = name;
      expectIssuePaths(conditionId, [
        'unitMachine.conditions.0.id',
        'unitMachine.transitions.0.conditions.0',
      ]);

      const roleName = cloneWorkflow(prdDrivenWorkflow);
      roleName.documentRoles[0] = name;
      for (const selector of roleName.contextSelectors) {
        if (selector.selector === 'document_role' && selector.role === 'prd') selector.role = name;
      }
      for (const machine of [roleName.taskMachine, roleName.unitMachine]) {
        for (const condition of machine.conditions) {
          if (
            (condition.implementation === 'builtin:document_role' ||
              condition.implementation === 'builtin:artifact_accepted') &&
            condition.bindings.role === 'prd'
          ) {
            condition.bindings.role = name;
          }
        }
      }
      expectIssuePaths(roleName, [
        'documentRoles.0',
        'contextSelectors.0.role',
        'taskMachine.conditions.0.bindings.role',
        'unitMachine.conditions.0.bindings.role',
      ]);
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
    duplicateConditionIds.unitMachine.transitions[1].conditions = ['prd-present', 'handoff-ready'];
    expectIssuePaths(duplicateConditionIds, ['unitMachine.conditions.1.id']);

    const ambiguousConditionBinding = cloneWorkflow(prdDrivenWorkflow);
    ambiguousConditionBinding.unitMachine.conditions[1] = {
      id: 'prd-present-again',
      implementation: 'builtin:document_role',
      bindings: { role: 'prd' },
    };
    ambiguousConditionBinding.unitMachine.transitions[1].conditions = [
      'prd-present-again',
      'handoff-ready',
    ];
    expectIssuePaths(ambiguousConditionBinding, ['unitMachine.conditions.1']);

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
    undeclaredTerminal.taskMachine.terminal = ['done', 'missing'];
    expectIssuePaths(undeclaredTerminal, ['taskMachine.terminal.1']);

    const emptyTerminal = cloneWorkflow(prdDrivenWorkflow);
    emptyTerminal.taskMachine.terminal = [];
    expect(parse(emptyTerminal).success).toBe(false);

    const unknownTransitionState = cloneWorkflow(prdDrivenWorkflow);
    unknownTransitionState.taskMachine.transitions.push({
      id: 'plan-alternate',
      from: 'open',
      to: 'planned',
      conditions: ['units-done'],
      priority: 2,
    });
    unknownTransitionState.taskMachine.transitions[0].to = 'missing';
    expectIssuePaths(unknownTransitionState, ['taskMachine.transitions.0.to']);

    const unknownTransitionSource = cloneWorkflow(quickFixWorkflow);
    unknownTransitionSource.taskMachine.transitions.push({
      id: 'ghost-start',
      from: 'missing',
      to: 'done',
      conditions: [],
      priority: 2,
    });
    const unknownTransitionSourceResult = parse(unknownTransitionSource);
    expect(unknownTransitionSourceResult.success).toBe(false);
    if (!unknownTransitionSourceResult.success) {
      expect(unknownTransitionSourceResult.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ['taskMachine', 'transitions', 1, 'from'],
          }),
        ])
      );
    }
    expectIssuePaths(unknownTransitionSource, ['taskMachine.transitions.1.from']);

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
    duplicatePriority.taskMachine.transitions.push({
      id: 'complete-alternate',
      from: 'planned',
      to: 'done',
      conditions: ['prd-present'],
      priority: 2,
    });
    duplicatePriority.taskMachine.transitions[1].from = 'open';
    duplicatePriority.taskMachine.transitions[1].priority = 1;
    expectIssuePaths(duplicatePriority, ['taskMachine.transitions.1.priority']);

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

    const reorderedDuplicateTransitionBinding = cloneWorkflow(prdDrivenWorkflow);
    reorderedDuplicateTransitionBinding.unitMachine.transitions.push({
      id: 'validate-reordered',
      from: 'implementing',
      to: 'validating',
      conditions: ['handoff-ready', 'contract-accepted'],
      priority: 2,
    });
    expectIssuePaths(reorderedDuplicateTransitionBinding, ['unitMachine.transitions.3']);

    const distinctConditionBindings = cloneWorkflow(prdDrivenWorkflow);
    distinctConditionBindings.unitMachine.transitions.push(
      {
        id: 'validate-contract-only',
        from: 'implementing',
        to: 'validating',
        conditions: ['contract-accepted'],
        priority: 2,
      },
      {
        id: 'validate-handoff-only',
        from: 'implementing',
        to: 'validating',
        conditions: ['handoff-ready'],
        priority: 3,
      }
    );
    expect(parse(distinctConditionBindings).success).toBe(true);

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

  it('validates work_item_state bindings against unit machine states', () => {
    const unitOnlyStateOnTask = cloneWorkflow(prdDrivenWorkflow);
    unitOnlyStateOnTask.taskMachine.conditions[1] = {
      id: 'units-done',
      implementation: 'builtin:work_item_state',
      bindings: { state: 'draft' },
    };
    expect(parse(unitOnlyStateOnTask).success).toBe(true);

    const unitOnlyStateOnUnit = cloneWorkflow(prdDrivenWorkflow);
    unitOnlyStateOnUnit.unitMachine.conditions.push({
      id: 'unit-state',
      implementation: 'builtin:work_item_state',
      bindings: { state: 'draft' },
    });
    expect(parse(unitOnlyStateOnUnit).success).toBe(true);

    const taskOnlyStateOnTask = cloneWorkflow(prdDrivenWorkflow);
    taskOnlyStateOnTask.taskMachine.conditions[1] = {
      id: 'units-done',
      implementation: 'builtin:work_item_state',
      bindings: { state: 'planned' },
    };
    expectIssuePaths(taskOnlyStateOnTask, ['taskMachine.conditions.1.bindings.state']);

    const taskOnlyStateOnUnit = cloneWorkflow(prdDrivenWorkflow);
    taskOnlyStateOnUnit.unitMachine.conditions.push({
      id: 'task-state',
      implementation: 'builtin:work_item_state',
      bindings: { state: 'planned' },
    });
    expectIssuePaths(taskOnlyStateOnUnit, ['unitMachine.conditions.4.bindings.state']);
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

  it('enforces integer and upper bounds for machine versions and transition priorities', () => {
    for (const machine of ['taskMachine', 'unitMachine'] as const) {
      const validVersion = cloneWorkflow(quickFixWorkflow);
      validVersion[machine].version = MAX_KFACTORY_WORKFLOW_MACHINE_VERSION;
      expect(parse(validVersion).success).toBe(true);

      const tooLargeVersion = cloneWorkflow(quickFixWorkflow);
      tooLargeVersion[machine].version = MAX_KFACTORY_WORKFLOW_MACHINE_VERSION + 1;
      expectIssuePaths(tooLargeVersion, [`${machine}.version`]);

      for (const version of [1.5, -1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
        const invalidVersion = cloneWorkflow(quickFixWorkflow);
        invalidVersion[machine].version = version;
        expectIssuePaths(invalidVersion, [`${machine}.version`]);
      }

      const validPriority = cloneWorkflow(quickFixWorkflow);
      validPriority[machine].transitions[0].priority = MAX_KFACTORY_WORKFLOW_TRANSITION_PRIORITY;
      expect(parse(validPriority).success).toBe(true);

      const tooLargePriority = cloneWorkflow(quickFixWorkflow);
      tooLargePriority[machine].transitions[0].priority =
        MAX_KFACTORY_WORKFLOW_TRANSITION_PRIORITY + 1;
      expectIssuePaths(tooLargePriority, [`${machine}.transitions.0.priority`]);

      for (const priority of [1.5, -1, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
        const invalidPriority = cloneWorkflow(quickFixWorkflow);
        invalidPriority[machine].transitions[0].priority = priority;
        expectIssuePaths(invalidPriority, [`${machine}.transitions.0.priority`]);
      }
    }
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
    tooManyRoles.documentRoles = [
      'prd',
      'contract',
      'validation-note',
      ...Array.from({ length: 30 }, (_, index) => `role-${index}`),
    ];
    expectIssuePaths(tooManyRoles, ['documentRoles']);

    const tooManySelectors = cloneWorkflow(quickFixWorkflow);
    tooManySelectors.documentRoles = Array.from({ length: 27 }, (_, index) => `role-${index}`);
    tooManySelectors.contextSelectors = [
      ...tooManySelectors.documentRoles.map(role => ({
        selector: 'document_role' as const,
        role,
      })),
      { selector: 'handoff_kind', kind: 'intermediate' },
      { selector: 'handoff_kind', kind: 'attempt' },
      { selector: 'handoff_kind', kind: 'final' },
      { selector: 'prerequisite_handoff_summary' },
      { selector: 'previous_attempt_summary' },
      { selector: 'unread_messages' },
    ];
    expectIssuePaths(tooManySelectors, ['contextSelectors']);

    const tooManyStates = cloneWorkflow(quickFixWorkflow);
    const extraStates = Array.from({ length: 63 }, (_, index) => `state-${index}`);
    tooManyStates.unitMachine.states = ['todo', 'done', ...extraStates];
    tooManyStates.unitMachine.initial = 'todo';
    tooManyStates.unitMachine.terminal = ['done', ...extraStates];
    expectIssuePaths(tooManyStates, ['unitMachine.states']);

    const tooManyConditions = cloneWorkflow(quickFixWorkflow);
    tooManyConditions.taskMachine.conditions = Array.from({ length: 65 }, (_, index) => ({
      id: `assertion-${index}`,
      implementation: 'manual:assertion' as const,
      bindings: {},
    }));
    expectIssuePaths(tooManyConditions, ['taskMachine.conditions']);

    const tooManyTransitions = cloneWorkflow(quickFixWorkflow);
    const transitionConditions = Array.from({ length: 8 }, (_, index) => ({
      id: `assertion-${index}`,
      implementation: 'manual:assertion' as const,
      bindings: {},
    }));
    tooManyTransitions.taskMachine.conditions = transitionConditions;
    tooManyTransitions.taskMachine.transitions = Array.from({ length: 129 }, (_, index) => ({
      id: `transition-${index}`,
      from: 'open',
      to: 'done',
      conditions: transitionConditions
        .filter((_, conditionIndex) => (index & (1 << conditionIndex)) !== 0)
        .map(condition => condition.id),
      priority: index + 1,
    }));
    expectIssuePaths(tooManyTransitions, ['taskMachine.transitions']);

    const oversized = cloneWorkflow(quickFixWorkflow);
    const conditionCount = 64;
    const transitionCount = 64;
    const oversizedConditions: KFactoryWorkflowDefinition['taskMachine']['conditions'] = Array.from(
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
    expect(JSON.stringify(oversized).length).toBeGreaterThan(MAX_KFACTORY_WORKFLOW_BYTES);
    expectIssuePaths(oversized, ['']);
  });
});

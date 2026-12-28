import { describe, expect, it, vi } from 'vitest';
import {
  controlLogBatchSchema,
  controlLogIdentitySchema,
  controlUploadFailureStartsEpisode,
  createControlDiagnosticProjector,
  createControlDiagnosticRecord,
  diagnosticDetail,
  isAgentBoardStartupDiagnostic,
  isProjectableControlDiagnostic,
  isQuietDrainInventoryDiagnostic,
  isTerminalControlDiagnostic,
  nativeConnectionPhases,
  quietDrainInventoryStatuses,
  terminalExecutionPhases,
  workloadFailures,
  workloadLimitSources,
  workloadPhases,
} from './control-diagnostics.js';

describe('control diagnostic schema compatibility', () => {
  it('accepts every canonical workload phase and failure and rejects unknown values', () => {
    for (const workloadPhase of workloadPhases) {
      expect(
        createControlDiagnosticRecord('control.workload', { phase: 'started', workloadPhase }, 1)
      ).toBeDefined();
    }
    for (const workloadFailure of workloadFailures) {
      expect(
        createControlDiagnosticRecord(
          'control.workload',
          { phase: 'failed', workloadPhase: 'failed', workloadFailure },
          1
        )
      ).toBeDefined();
    }
    expect(
      createControlDiagnosticRecord(
        'control.workload',
        { phase: 'started', workloadPhase: 'unknown' },
        1
      )
    ).toBeUndefined();
    expect(
      createControlDiagnosticRecord(
        'control.workload',
        { phase: 'failed', workloadPhase: 'failed', workloadFailure: 'unknown' },
        1
      )
    ).toBeUndefined();
  });

  it('accepts every canonical workload limit source and rejects unknown values', () => {
    for (const workloadLimitSource of workloadLimitSources) {
      expect(
        createControlDiagnosticRecord(
          'control.workload',
          { phase: 'started', workloadPhase: 'applied', workloadLimitSource },
          1
        )
      ).toBeDefined();
    }
    expect(
      createControlDiagnosticRecord(
        'control.workload',
        { phase: 'started', workloadPhase: 'applied', workloadLimitSource: 'unknown' },
        1
      )
    ).toBeUndefined();
  });

  it('retains every shared workload statistics field through strict filtering', () => {
    const stats = {
      oomKills: 1,
      oomGroupKills: 0,
      toolOomKills: 1,
      serverOomKills: 0,
      currentBytes: 11,
      peakBytes: 12,
      anonBytes: 13,
      fileBytes: 14,
      shmemBytes: 15,
      pressureSomeTotal: 16,
      pressureFullTotal: 17,
      pressureAvailable: true,
      memoryMaxEvents: 18,
      memoryOomEvents: 19,
      cpuUsageUsec: 20,
      cpuThrottledUsec: 21,
      cpuThrottleCount: 22,
      ioReadBytes: 23,
      ioWriteBytes: 24,
      toolCurrentBytes: 25,
      toolPeakBytes: 26,
      toolAnonBytes: 27,
      toolFileBytes: 28,
      toolShmemBytes: 29,
      toolCpuUsageUsec: 30,
      toolIoReadBytes: 31,
      toolIoWriteBytes: 32,
      serverCurrentBytes: 33,
      serverPeakBytes: 34,
      serverAnonBytes: 35,
      serverFileBytes: 36,
      serverShmemBytes: 37,
      serverCpuUsageUsec: 38,
    };
    const record = createControlDiagnosticRecord(
      'control.workload',
      { phase: 'started', workloadPhase: 'stats', ...stats },
      1
    );
    expect(record?.fields).toEqual({ phase: 'started', workloadPhase: 'stats', ...stats });
  });

  it('classifies and projects every terminal execution phase, including deadline_expired', () => {
    const lines: string[] = [];
    const projector = createControlDiagnosticProjector({
      enabled: true,
      write: line => lines.push(line),
    });
    for (const phase of terminalExecutionPhases) {
      const record = createControlDiagnosticRecord('session.execution', { phase }, 1);
      expect(record).toBeDefined();
      expect(isTerminalControlDiagnostic(record!)).toBe(true);
      expect(isProjectableControlDiagnostic('session.execution', { phase })).toBe(true);
      projector('session.execution', { phase });
    }
    expect(lines).toHaveLength(terminalExecutionPhases.length);
    expect(lines.some(line => line.includes('"phase":"deadline_expired"'))).toBe(true);
    for (const phase of ['abort_started', 'prompt_started']) {
      const record = createControlDiagnosticRecord('session.execution', { phase }, 1);
      expect(record).toBeDefined();
      expect(isTerminalControlDiagnostic(record!)).toBe(false);
      expect(isProjectableControlDiagnostic('session.execution', { phase })).toBe(false);
    }
  });

  it('accepts only the closed board outcomes and does not change native stderr projection', () => {
    const outcomes = [
      ['initial_discriminator_aborted', 'failed'],
      ['startup_retry', 'retry_scheduled'],
      ['recovered', 'completed'],
      ['unsupported', 'completed'],
      ['readiness_failed', 'failed'],
      ['retry_failed', 'failed'],
    ] as const;
    const batch = {
      version: 1,
      sequence: 1,
      droppedRecords: 0,
      records: outcomes.map(([boardRead, phase]) => ({
        timestamp: 1,
        event: 'control.request',
        fields: { phase, boardRead },
      })),
    };
    expect(
      controlLogBatchSchema.parse(batch).records.filter(isAgentBoardStartupDiagnostic)
    ).toEqual(batch.records);
    const record = batch.records[0];
    expect(record).toBeDefined();
    for (const fields of [
      { phase: 'failed', boardRead: 'unknown' },
      { ...record?.fields, rawBody: 'synthetic' },
    ]) {
      expect(
        controlLogBatchSchema.safeParse({ ...batch, records: [{ ...record, fields }] }).success
      ).toBe(false);
    }
    const write = vi.fn();
    const projector = createControlDiagnosticProjector({ enabled: true, write });
    for (const entry of batch.records) projector(entry.event, entry.fields);
    expect(write).not.toHaveBeenCalled();
  });

  it('accepts only fixed terminal failure fields and valid HTTP status values', () => {
    const fields = { terminalFailureCode: 'snapshot_failed', statusCode: 503 };
    expect(createControlDiagnosticRecord('control.terminal', fields, 20)).toEqual({
      timestamp: 20,
      event: 'control.terminal',
      fields,
    });
    expect(
      createControlDiagnosticRecord('control.terminal', { ...fields, sessionId: 'session-1' }, 20)
    ).toBeUndefined();
    expect(
      createControlDiagnosticRecord('control.terminal', { ...fields, statusCode: 600 }, 20)
    ).toBeUndefined();
    expect(
      createControlDiagnosticRecord('control.terminal', { terminalFailureCode: 'arbitrary' }, 20)
    ).toBeUndefined();
  });

  it('retains no-progress tool and workload counters without accepting tool content', () => {
    const deadline = createControlDiagnosticRecord(
      'session.execution',
      {
        phase: 'deadline_expired',
        reason: 'no_progress',
        rootKiloSessionId: 'ses_root',
        kiloSessionId: 'ses_child',
        eventType: 'message.part.updated',
        partId: 'part_1',
        toolStatus: 'running',
        toolObservedAt: 10,
        outputBytes: 0,
        command: 'secret',
      },
      20
    );
    const workload = createControlDiagnosticRecord(
      'control.workload',
      {
        phase: 'completed',
        workloadPhase: 'stats',
        scopeId: 'scope_1',
        memoryMaxEvents: 4,
        cpuUsageUsec: 900,
        cpuThrottledUsec: 75,
        ioReadBytes: 130,
        toolCpuUsageUsec: 800,
        serverCpuUsageUsec: 100,
        toolIoReadBytes: 120,
        toolOomKills: 3,
        serverOomKills: 0,
        toolCurrentBytes: 9_000,
        toolFileBytes: 3_500,
        toolShmemBytes: 1_200,
        serverCurrentBytes: 2_000,
        serverAnonBytes: 1_700,
      },
      21
    );
    const records = controlLogBatchSchema.parse({
      version: 1,
      sequence: 1,
      droppedRecords: 0,
      records: [deadline, workload],
    }).records;
    expect(records[0]?.fields).toMatchObject({ partId: 'part_1', toolStatus: 'running' });
    expect(records[1]?.fields).toMatchObject({
      cpuUsageUsec: 900,
      memoryMaxEvents: 4,
      toolCpuUsageUsec: 800,
      serverCpuUsageUsec: 100,
      toolIoReadBytes: 120,
      toolOomKills: 3,
      serverOomKills: 0,
      toolCurrentBytes: 9_000,
      toolFileBytes: 3_500,
      toolShmemBytes: 1_200,
      serverCurrentBytes: 2_000,
      serverAnonBytes: 1_700,
    });
    expect(JSON.stringify(records)).not.toContain('secret');
  });

  it('keeps memory protection and hold records whole and projects them to native logs', () => {
    const records = [
      createControlDiagnosticRecord(
        'control.workload',
        {
          phase: 'failed',
          workloadPhase: 'protection',
          workloadFailure: 'oom_score_write_failed',
          scopeId: 'scope_1',
        },
        1
      ),
      createControlDiagnosticRecord(
        'control.workload',
        { phase: 'completed', workloadPhase: 'protection', serverMinBytes: 1_073_741_824 },
        2
      ),
      createControlDiagnosticRecord(
        'wrapper.lifecycle',
        {
          phase: 'kilo_memory_hold_started',
          currentBytes: 11_810_496_512,
          aggregateMaxBytes: 11_811_160_064,
          memoryMaxEvents: 42,
        },
        3
      ),
      createControlDiagnosticRecord(
        'wrapper.lifecycle',
        {
          phase: 'kilo_memory_hold_ended',
          memoryHoldOutcome: 'expired',
          elapsedMs: 600_000,
          currentBytes: 11_810_496_512,
          aggregateMaxBytes: 11_811_160_064,
          memoryMaxEvents: 90,
        },
        4
      ),
    ];
    expect(records.map(record => record?.fields)).toEqual([
      {
        phase: 'failed',
        workloadPhase: 'protection',
        workloadFailure: 'oom_score_write_failed',
        scopeId: 'scope_1',
      },
      { phase: 'completed', workloadPhase: 'protection', serverMinBytes: 1_073_741_824 },
      {
        phase: 'kilo_memory_hold_started',
        currentBytes: 11_810_496_512,
        aggregateMaxBytes: 11_811_160_064,
        memoryMaxEvents: 42,
      },
      {
        phase: 'kilo_memory_hold_ended',
        memoryHoldOutcome: 'expired',
        elapsedMs: 600_000,
        currentBytes: 11_810_496_512,
        aggregateMaxBytes: 11_811_160_064,
        memoryMaxEvents: 90,
      },
    ]);
    expect(
      records.map(record => isProjectableControlDiagnostic(record!.event, record!.fields))
    ).toEqual([true, false, true, true]);
  });

  it('accepts records written before publication diagnostics were extended', () => {
    expect(
      controlLogBatchSchema.parse({
        version: 1,
        sequence: 7,
        droppedRecords: 0,
        records: [
          {
            timestamp: 1,
            event: 'control.event',
            fields: { phase: 'sent', category: 'session_event', sequence: 1 },
          },
        ],
      }).records
    ).toHaveLength(1);
  });

  it('preserves publication correlation fields through the accepted batch schema', () => {
    const record = createControlDiagnosticRecord(
      'control.event',
      {
        phase: 'publication_failed',
        category: 'session_event',
        wrapperInstanceId: '11111111-1111-4111-8111-111111111111',
        nativeRuntimeId: '22222222-2222-4222-8222-222222222222',
        rootKiloSessionId: 'ses_root',
        receiptId: '33333333-3333-4333-8333-333333333333',
        requestId: '44444444-4444-4444-8444-444444444444',
        sequence: 4,
        eventType: 'message.part.updated',
        failureReason: 'socket_overflow',
        pendingCount: 2,
        pendingBytes: 512,
        socketBufferedBytes: 1024,
      },
      1
    );
    const [accepted] = controlLogBatchSchema.parse({
      version: 1,
      sequence: 1,
      droppedRecords: 0,
      records: [record],
    }).records;
    expect(accepted?.fields).toMatchObject({
      wrapperInstanceId: '11111111-1111-4111-8111-111111111111',
      nativeRuntimeId: '22222222-2222-4222-8222-222222222222',
      rootKiloSessionId: 'ses_root',
      receiptId: '33333333-3333-4333-8333-333333333333',
      requestId: '44444444-4444-4444-8444-444444444444',
      eventType: 'message.part.updated',
      failureReason: 'socket_overflow',
      pendingCount: 2,
      pendingBytes: 512,
      socketBufferedBytes: 1024,
    });
  });
  it('preserves terminal control socket decision fields through the accepted batch schema', () => {
    const record = createControlDiagnosticRecord(
      'control.socket',
      {
        phase: 'reconnect_exhausted',
        attempt: 7,
        elapsedMs: 90_000,
        deadlineAt: 1_700_000_090_000,
        reason: 'reconnect_budget_exhausted',
        wrapperInstanceId: '11111111-1111-4111-8111-111111111111',
        connectionId: 'connection_1',
      },
      1
    );
    expect(record).toBeDefined();
    expect(record?.fields).toMatchObject({
      phase: 'reconnect_exhausted',
      attempt: 7,
      elapsedMs: 90_000,
      deadlineAt: 1_700_000_090_000,
      reason: 'reconnect_budget_exhausted',
      wrapperInstanceId: '11111111-1111-4111-8111-111111111111',
      connectionId: 'connection_1',
    });
    expect(
      controlLogBatchSchema.safeParse({
        version: 1,
        sequence: 1,
        droppedRecords: 0,
        records: [record],
      }).success
    ).toBe(true);
  });

  it('accepts every shared native connection phase and rejects an unknown one', () => {
    for (const phase of nativeConnectionPhases) {
      expect(
        createControlDiagnosticRecord(
          'wrapper.status',
          { phase: 'status', nativeConnectionPhase: phase },
          1
        )
      ).toBeDefined();
    }
    expect(
      createControlDiagnosticRecord(
        'wrapper.status',
        { phase: 'status', nativeConnectionPhase: 'nonsense' },
        1
      )
    ).toBeUndefined();
  });

  it('accepts the periodic status and normal transition fields', () => {
    const record = createControlDiagnosticRecord(
      'wrapper.status',
      {
        phase: 'status',
        elapsedMs: 60_000,
        nativeConnectionPhase: 'connected',
        attempt: 2,
        outboxBytes: 12,
        sessionCount: 1,
        preparingCount: 1,
        activeTurnCount: 1,
        recentTerminalCount: 1,
        runtimeCount: 1,
        suspectedCount: 1,
        restartingCount: 1,
        unavailableCount: 1,
        allocationId: 'alloc-1',
        wrapperInstanceId: '11111111-1111-4111-8111-111111111111',
      },
      1
    );
    expect(record?.fields).toMatchObject({
      phase: 'status',
      nativeConnectionPhase: 'connected',
      sessionCount: 1,
      outboxBytes: 12,
    });
    expect(
      createControlDiagnosticRecord(
        'wrapper.lifecycle',
        {
          phase: 'session_outcome',
          status: 'failed',
          sessionId: 'ses_1',
          outcomeReason: 'no_progress',
        },
        1
      )?.fields
    ).toMatchObject({ phase: 'session_outcome', outcomeReason: 'no_progress' });
  });

  it('accepts the quiet-drain inventory record and selects only that record', () => {
    const bounded = {
      phase: 'background_inventory',
      sessionId: 'workspace_1',
      kiloSessionId: 'ses_1',
      messageId: 'message_fixture_1',
      attemptId: '11111111-1111-4111-8111-111111111111',
      observation: 'best_effort',
      runningJobs: 2,
      shellJobs: 1,
      subagentJobs: 1,
      sessionsInTree: 2,
      waits: 1,
      atLimit: true,
    } as const;
    const records = quietDrainInventoryStatuses.map(status =>
      createControlDiagnosticRecord('session.execution', { status, ...bounded }, 20)
    );
    expect(
      records.every(record => record !== undefined && isQuietDrainInventoryDiagnostic(record))
    ).toBe(true);
    expect(
      records.every(
        record =>
          controlLogBatchSchema.safeParse({
            version: 1,
            sequence: 0,
            droppedRecords: 0,
            records: [record],
          }).success
      )
    ).toBe(true);

    const outcome = createControlDiagnosticRecord(
      'session.execution',
      { phase: 'session_outcome', status: 'completed' },
      20
    );
    expect(outcome).toBeDefined();
    expect(isQuietDrainInventoryDiagnostic(outcome!)).toBe(false);
    const otherEvent = createControlDiagnosticRecord(
      'control.request',
      { phase: 'status', status: 'ok' },
      20
    );
    expect(otherEvent).toBeDefined();
    expect(isQuietDrainInventoryDiagnostic(otherEvent!)).toBe(false);

    expect(
      createControlDiagnosticRecord(
        'session.execution',
        { ...bounded, status: 'ok', runningJobs: -1 },
        20
      )
    ).toBeUndefined();
    expect(
      createControlDiagnosticRecord(
        'session.execution',
        { ...bounded, status: 'ok', attemptId: '' },
        20
      )
    ).toBeUndefined();
    expect(
      createControlDiagnosticRecord(
        'session.execution',
        { ...bounded, status: 'ok', attemptId: 'private attempt text' },
        20
      )
    ).toBeUndefined();

    const filtered = createControlDiagnosticRecord(
      'session.execution',
      { ...bounded, status: 'ok', prompt: 'private prompt', command: 'private command' },
      20
    );
    expect(filtered?.fields).not.toHaveProperty('prompt');
    expect(filtered?.fields).not.toHaveProperty('command');
    expect(
      controlLogBatchSchema.safeParse({
        version: 1,
        sequence: 0,
        droppedRecords: 0,
        records: [
          {
            timestamp: 20,
            event: 'session.execution',
            fields: { phase: 'background_inventory', status: 'ok', command: 'private command' },
          },
        ],
      }).success
    ).toBe(false);
  });

  it('validates control log identities through the canonical sandbox id rule', () => {
    const identity = {
      allocationId: 'allocation_test',
      wrapperInstanceId: '0fce125c-54a3-4143-b503-b7775c4d2135',
    };
    for (const sandboxId of ['sandbox_test', 'sandbox-test:1.2', 'sbx.test'])
      expect(controlLogIdentitySchema.safeParse({ ...identity, sandboxId }).success).toBe(true);
    for (const sandboxId of ['.', '..', 'a b', ''])
      expect(controlLogIdentitySchema.safeParse({ ...identity, sandboxId }).success).toBe(false);
  });

  it('drops free-text prompts and unknown secret fields from a diagnostic record', () => {
    const prompt = 'Summarize the private customer contract';
    const record = createControlDiagnosticRecord(
      'control.socket',
      {
        phase: 'hello_rejected',
        reason: 'permanent_hello_rejection',
        prompt,
        authorization: 'Bearer super-secret-token',
      },
      1
    );
    expect(record?.fields).not.toHaveProperty('prompt');
    expect(record?.fields).not.toHaveProperty('authorization');
    expect(JSON.stringify(record)).not.toContain(prompt);
    expect(JSON.stringify(record)).not.toContain('super-secret-token');
  });
});

describe('diagnosticDetail', () => {
  it('keeps a bounded reason on lifecycle records', () => {
    expect(diagnosticDetail('feed_failed')).toBe('feed_failed');
    expect(diagnosticDetail(` ${'x'.repeat(200)} `)?.length).toBe(128);
    const record = createControlDiagnosticRecord(
      'wrapper.lifecycle',
      {
        phase: 'stopping',
        exitCode: 1,
        retirementCause: 'event_feed_unhealthy',
        detail: 'feed_failed',
      },
      1
    );
    expect(record?.fields).toMatchObject({
      phase: 'stopping',
      retirementCause: 'event_feed_unhealthy',
      detail: 'feed_failed',
    });
  });
});

describe('native diagnostic projector', () => {
  function collect() {
    const lines: string[] = [];
    return {
      lines,
      projector: createControlDiagnosticProjector({
        enabled: true,
        write: line => lines.push(line),
        now: () => 1,
      }),
    };
  }

  it('no-ops unless the native gate is set', () => {
    const lines: string[] = [];
    const projector = createControlDiagnosticProjector({
      enabled: false,
      write: line => lines.push(line),
    });
    projector('wrapper.lifecycle', { phase: 'ready' });
    expect(lines).toHaveLength(0);
  });

  it('projects an allowlisted lifecycle line and drops detail and reason', () => {
    const { lines, projector } = collect();
    projector('wrapper.lifecycle', {
      phase: 'failed',
      retirementCause: 'process_exited',
      detail: 'private detail',
      reason: 'private reason',
    });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? '{}') as { fields: Record<string, unknown> };
    expect(record.fields).toMatchObject({ phase: 'failed', retirementCause: 'process_exited' });
    expect(record.fields).not.toHaveProperty('detail');
    expect(record.fields).not.toHaveProperty('reason');
    expect(lines[0]).not.toContain('private');
  });

  it('does not project heartbeats, keepalive, or retry scheduling', () => {
    const { lines, projector } = collect();
    expect(isProjectableControlDiagnostic('control.heartbeat', { phase: 'sent' })).toBe(false);
    projector('control.heartbeat', { phase: 'sent' });
    projector('control.socket', { phase: 'keepalive_sent' });
    projector('control.socket', { phase: 'keepalive_failed' });
    projector('wrapper.lifecycle', { phase: 'retry_scheduled' });
    expect(lines).toHaveLength(0);
  });

  it('projects the owner lines and a failed upload', () => {
    const { lines, projector } = collect();
    projector('control.upload', { phase: 'failed', category: 'network_failure' });
    projector('wrapper.lifecycle', { phase: 'kilo_restarting', kiloRestartReason: 'hang' });
    projector('wrapper.lifecycle', {
      phase: 'prepare_failed',
      preparationStep: 'clone',
      subtype: 'git_clone_timeout',
    });
    projector('wrapper.lifecycle', { phase: 'failed', retirementCause: 'unhandled_rejection' });
    projector('control.socket', { phase: 'connect_attempt', ok: false });
    expect(lines).toHaveLength(5);
  });

  it('projects the catalog recovery restart reason', () => {
    const { lines, projector } = collect();
    projector('wrapper.lifecycle', { phase: 'kilo_restarting', kiloRestartReason: 'catalog' });
    projector('wrapper.lifecycle', { phase: 'kilo_restarted', kiloRestartReason: 'catalog' });
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      fields: { phase: 'kilo_restarting', kiloRestartReason: 'catalog' },
    });
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({
      fields: { phase: 'kilo_restarted', kiloRestartReason: 'catalog' },
    });
  });

  it('projects the normal transitions and the periodic status line and drops detail and reason', () => {
    const { lines, projector } = collect();
    projector('wrapper.lifecycle', { phase: 'session_ready', sessionId: 'ses_1' });
    projector('wrapper.lifecycle', {
      phase: 'session_outcome',
      status: 'failed',
      sessionId: 'ses_1',
      outcomeReason: 'no_progress',
    });
    projector('wrapper.status', {
      phase: 'status',
      elapsedMs: 60_000,
      nativeConnectionPhase: 'connecting',
      attempt: 1,
      outboxBytes: 0,
      sessionCount: 0,
      preparingCount: 0,
      activeTurnCount: 0,
      recentTerminalCount: 0,
      runtimeCount: 0,
      suspectedCount: 0,
      restartingCount: 0,
      unavailableCount: 0,
      detail: 'private detail',
      reason: 'private reason',
    });
    projector('control.workload', { phase: 'started', workloadPhase: 'applied' });
    expect(lines).toHaveLength(4);
    const status = JSON.parse(lines[2] ?? '{}') as { fields: Record<string, unknown> };
    expect(status.fields).toMatchObject({ phase: 'status', nativeConnectionPhase: 'connecting' });
    expect(status.fields).not.toHaveProperty('detail');
    expect(status.fields).not.toHaveProperty('reason');
    expect(lines[2]).not.toContain('private');
  });

  it('projects only the production workload apply and failure shapes', () => {
    const { lines, projector } = collect();
    // The actual `initializeControlWorkload` success shape.
    projector('control.workload', {
      phase: 'started',
      workloadPhase: 'applied',
      containerLimitBytes: 4_000,
      aggregateMaxBytes: 3_000,
      toolsMaxBytes: 1_500,
      reserveBytes: 1_000,
      appliedMaxBytes: 3_000,
      readbackMaxBytes: 3_000,
      cpuController: false,
      siblingProtection: false,
      workloadLimitSource: 'cgroup',
    });
    // A completed rollback is not a projectable workload event.
    projector('control.workload', { phase: 'completed', workloadPhase: 'rollback' });
    // Workload stats and OOM readings never become a line.
    projector('control.workload', {
      phase: 'completed',
      workloadPhase: 'stats',
      oomKills: 4,
      oomGroupKills: 2,
      currentBytes: 512,
      peakBytes: 1_024,
      pressureSomeTotal: 3,
      pressureFullTotal: 1,
    });
    // A status record without the status phase is not projectable.
    projector('wrapper.status', { nativeConnectionPhase: 'idle' });
    // The production failure shape does project.
    projector('control.workload', {
      phase: 'failed',
      workloadPhase: 'failed',
      workloadFailure: 'flag_off',
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"workloadPhase":"applied"');
    expect(lines[0]).toContain('"toolsMaxBytes":1500');
    expect(lines[1]).toContain('"workloadFailure":"flag_off"');
    expect(lines.join('\n')).not.toContain('oomKills');
  });

  it('projects a socket close and hello rejection but not a successful connect attempt', () => {
    const { lines, projector } = collect();
    projector('control.socket', { phase: 'closed' });
    projector('control.socket', { phase: 'hello_rejected' });
    projector('control.socket', { phase: 'connect_attempt', ok: true });
    expect(lines).toHaveLength(2);
  });
});

describe('controlUploadFailureStartsEpisode', () => {
  it('starts on the first failure and on a category change, not on repeats', () => {
    expect(
      controlUploadFailureStartsEpisode(undefined, {
        category: 'http_rejection',
        statusCode: 500,
      })
    ).toBe(true);
    const server = { category: 'http_rejection' as const, statusCode: 500 };
    // 500 then 502 is the same episode.
    expect(
      controlUploadFailureStartsEpisode(server, { category: 'http_rejection', statusCode: 502 })
    ).toBe(false);
    expect(controlUploadFailureStartsEpisode(server, { category: 'timeout' })).toBe(true);
  });

  it('treats a later 401/403 as one transition episode', () => {
    const server = { category: 'http_rejection' as const, statusCode: 500 };
    expect(
      controlUploadFailureStartsEpisode(server, { category: 'http_rejection', statusCode: 403 })
    ).toBe(true);
    const auth = { category: 'http_rejection' as const, statusCode: 403 };
    expect(
      controlUploadFailureStartsEpisode(auth, { category: 'http_rejection', statusCode: 401 })
    ).toBe(false);
    expect(controlUploadFailureStartsEpisode(auth, { category: 'timeout' })).toBe(true);
  });
});

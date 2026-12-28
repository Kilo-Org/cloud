# Cloud Agent alarm diagnostics in Axiom

A logpush alarm record in `cloudflare-logpush` carries the entrypoint, the outcome and `Event.ScheduledTimeMs`, but no Durable Object identity. A canceled delivery runs no handler code, so it cannot report itself either. `alarm_schedule` closes that gap for the writes it covers: `SandboxControl` emits one line from its cold-start and maintenance arming paths and `SandboxSession` emits one line from its main arming path, each time the alarm write changes the instant, with the object name, the chosen instant and the instant the write replaced. Not every alarm write emits the line.

A write replaces the pending alarm. When that delivery is already due, the runtime cancels it, and `replacedAt` equals the `Event.ScheduledTimeMs` of the canceled record. The match identifies a candidate object, not a confirmed one, because the record itself carries no object identity. One line per instant change keeps the volume at the alarm rate: a task that recomputes the same instant writes nothing.

## Fields

| Field | Meaning |
|:---|:---|
| `entrypoint` | `SandboxControl` or `SandboxSession`, the same value logpush reports. |
| `objectName` | The Durable Object name: the sandbox id for `SandboxControl`, the session id from the DO name for `SandboxSession`. |
| `source` | `cold_start` for the constructor path, `arm` for a task or the handler. |
| `alarmAt` | The instant the write chose. The runtime clamps an instant in the past to now, so the stored alarm can be later. |
| `replacedAt` | The instant the write replaced, or null when no alarm was pending. |

Limits: a delete is not recorded, and a write that keeps the instant is not recorded. Several writes in the logging objects bypass `logAlarmSchedule`: `SandboxControl`'s `armSandboxAlarmBy` and both objects' `runSocketOnlyAlarm` re-arm, plus `SandboxSession`'s `armHostedPrecreateRecovery` and `armUtsSocketAlarm`. `PreviewTunnel` arms its browser alarm in `armBrowserAlarmNow` without emitting the line, and the production objects `SandboxContainers`, `EnvironmentBuild`, `PreviewTunnel`, and `StreamTicketNonceDO` never emit it. The retired `VercelSnapshotBuild` is a no-op tombstone that arms no alarm. A canceled delivery caused by an unlogged write has no `alarm_schedule` line and is not counted by either cancellation query.

## Alarm writes by object

Use a 15-minute range after rollout, then widen it. A high write count names the objects that re-arm most. `pending` counts the writes that replaced an existing instant. Only those can cancel a delivery, and only when that delivery is already due. A write count is a signal to investigate, not proof of a cancellation: confirm it with the two queries below.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'alarm_schedule'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.diagnosticEvent) == 'alarm_schedule'
| summarize writes=count(), pending=countif(tolong(r.replacedAt) > 0),
    firstAt=min(todatetime(r.time)), lastAt=max(todatetime(r.time))
    by entrypoint=tostring(r.entrypoint), objectName=tostring(r.objectName), source=tostring(r.source)
| order by writes desc
```

## Canceled deliveries with their own matching line

A write made by the wake that is then canceled stays with that record, so this is the direct attribution. It counts the record once, also when its line repeats. It counts only a line whose `replacedAt` equals the record's `Event.ScheduledTimeMs`, because that is the instant the write replaced. The two queries do not overlap: this one needs a matching line, and the next one keeps a candidate only when its single delivery has no line.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next' and EventType == 'alarm' and Outcome == 'canceled'
| project record=tostring(_time), entrypoint=tostring(Entrypoint),
    instant=tolong(['Event.ScheduledTimeMs']), Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.diagnosticEvent) == 'alarm_schedule'
| where tolong(r.replacedAt) == instant
| summarize objectName=take_any(tostring(r.objectName)), source=take_any(tostring(r.source))
    by record, entrypoint
| summarize canceled=count() by entrypoint, objectName, source
| order by canceled desc
```

## Canceled deliveries without a line: candidates only

A canceled record that carries no `alarm_schedule` line can still be matched to a write from another request by the instant. The result is a candidate, not proof. The query first counts every canceled delivery at the instant, including one that carries its own line, and every write for that instant. It returns a candidate only when the instant has exactly one delivery, that delivery has no line, and exactly one write. A directly attributed delivery at the same instant therefore cannot lend its write to another delivery, and two writes stay unattributed also when one object emitted both. `candidateDeliveries` counts deliveries, not instants.

A record that carries a line naming a different instant is in neither query. A high `cold_start` count alone is not a cancellation either: the write must land while that delivery is due.

```apl
(['cloudflare-logpush']
    | where ScriptName == 'cloud-agent-next' and EventType == 'alarm' and Outcome == 'canceled'
    | project alarmKey=strcat(tostring(Entrypoint), '|', tostring(tolong(['Event.ScheduledTimeMs']))),
        alarmEntrypoint=tostring(Entrypoint),
        lined=tostring(Logs) has_cs 'alarm_schedule'
    | summarize deliveries=count(), lined=countif(lined == true) by alarmEntrypoint, alarmKey)
| join kind=inner (
    ['cloudflare-logpush']
    | where ScriptName == 'cloud-agent-next'
    | where tostring(Logs) has_cs 'alarm_schedule'
    | project Logs
    | mv-expand Logs
    | extend r = parse_json(tostring(Logs.Message[0]))
    | where tostring(r.diagnosticEvent) == 'alarm_schedule' and tolong(r.replacedAt) > 0
    | project writeKey=strcat(tostring(r.entrypoint), '|', tostring(tolong(r.replacedAt))),
        writeEntrypoint=tostring(r.entrypoint), objectName=tostring(r.objectName),
        source=tostring(r.source)
    | summarize writes=count(), objectName=take_any(objectName), source=take_any(source)
        by writeEntrypoint, writeKey)
on $left.alarmKey == $right.writeKey
| where deliveries == 1 and lined == 0 and writes == 1
| summarize candidateDeliveries=sum(deliveries) by entrypoint=alarmEntrypoint, objectName, source
| order by candidateDeliveries desc
```

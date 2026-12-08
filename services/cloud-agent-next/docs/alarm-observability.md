# Cloud Agent alarm diagnostics in Axiom

A logpush alarm record in `cloudflare-logpush` carries the entrypoint, the outcome and `Event.ScheduledTimeMs`, but no Durable Object identity. A canceled delivery runs no handler code, so it cannot report itself either. `alarm_schedule` closes that gap: the `SandboxControl` and `SandboxSession` Durable Objects write one line each time an alarm write changes the instant, with the object name, the chosen instant and the instant the write replaced.

A write replaces the pending alarm, and the runtime cancels a delivery whose alarm was replaced. So `replacedAt` is also the `Event.ScheduledTimeMs` of the delivery that write cancels. One line per instant change keeps the volume at the alarm rate: a task that recomputes the same instant writes nothing.

## Fields

| Field | Meaning |
|:---|:---|
| `entrypoint` | `SandboxControl` or `SandboxSession`, the same value logpush reports. |
| `objectName` | The Durable Object name: the sandbox id for `SandboxControl`, the session id from the DO name for `SandboxSession`. |
| `source` | `cold_start` for the constructor path, `arm` for a task or the handler. |
| `alarmAt` | The instant the write chose. The runtime clamps an instant in the past to now, so the stored alarm can be later. |
| `replacedAt` | The instant the write replaced, or null when no alarm was pending. |

Limits: a delete is not recorded, and a write that keeps the instant is not recorded. `SandboxContainers`, the environment and snapshot builds, and the stream-ticket nonce DO do not emit this line.

## Alarm writes by object

Use a 15-minute range after rollout, then widen it. A high write count on one object with `source=cold_start` means each wake replaces the alarm that woke it, which cancels that delivery.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'alarm_schedule'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.diagnosticEvent) == 'alarm_schedule'
| summarize writes=count(), firstAt=min(todatetime(r.time)), lastAt=max(todatetime(r.time))
    by entrypoint=tostring(r.entrypoint), objectName=tostring(r.objectName), source=tostring(r.source)
| order by writes desc
```

## Canceled deliveries that carry their schedule line

A write made by the wake that is then canceled stays with that record, so this is the direct attribution. Most constructor-path cancels appear here.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next' and EventType == 'alarm' and Outcome == 'canceled'
| where array_length(Logs) > 0
| project entrypoint=tostring(Entrypoint), Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.diagnosticEvent) == 'alarm_schedule'
| summarize canceled=count() by entrypoint, objectName=tostring(r.objectName), source=tostring(r.source)
| order by canceled desc
```

## Canceled deliveries without their own line

A write from a separate request replaces the alarm of a due delivery, and the canceled record has no log. Match it to its write by the replaced instant and the entrypoint. A match means one object wrote the instant that another delivery was waiting for.

```apl
union
    (['cloudflare-logpush']
        | where ScriptName == 'cloud-agent-next' and EventType == 'alarm' and Outcome == 'canceled'
        | project kind='canceled', entrypoint=tostring(Entrypoint),
            instant=tolong(['Event.ScheduledTimeMs']), objectName='', source=''),
    (['cloudflare-logpush']
        | where ScriptName == 'cloud-agent-next'
        | where tostring(Logs) has_cs 'alarm_schedule'
        | project Logs
        | mv-expand Logs
        | extend r = parse_json(tostring(Logs.Message[0]))
        | where tostring(r.diagnosticEvent) == 'alarm_schedule'
        | project kind='schedule', entrypoint=tostring(r.entrypoint),
            instant=tolong(r.replacedAt), objectName=tostring(r.objectName), source=tostring(r.source))
| summarize canceled=countif(kind == 'canceled'), writes=countif(kind == 'schedule'),
    objectName=take_any(objectName), source=take_any(source)
    by entrypoint, instant
| where canceled > 0 and writes > 0
| summarize canceled=count() by objectName, source
| order by canceled desc
```

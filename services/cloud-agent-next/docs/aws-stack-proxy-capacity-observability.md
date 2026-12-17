# AWS stack-proxy capacity in Axiom

The shared AWS stack proxy reports the capacity of its TLS and HTTP listeners in the same
per-minute diagnostics message as its bounded egress failure counters. Capacity is reported in
every interval, including quiet intervals with no failures and no rejected connections, so an
idle proxy and a busy proxy are both visible. The diagnostic schema, field bounds and rollout
order are in [aws-byoc.md](aws-byoc.md#stack-proxy).

## Fields

The Worker logs one info line per listener per interval with
`logTag: aws_stack_proxy_listener_capacity`. When utilization is sustained high it also logs one
warn line with `logTag: aws_stack_proxy_listener_capacity_warning`.

| Field | Meaning |
|:---|:---|
| `logTag` | `aws_stack_proxy_listener_capacity` or `aws_stack_proxy_listener_capacity_warning`. |
| `protocol` | `http` or `https`; at most one entry per protocol per interval. |
| `limit` | The listener's actual configured connection limit, read from the listener; not a fixed constant in diagnostics. |
| `activeSockets` | Sockets accepted and still open at the interval end. Rejected sockets are not counted. |
| `peakSockets` | The highest number of accepted sockets open at once during the interval. |
| `peakUtilization` | `peakSockets / limit`, from 0 to 1; consistent with the reported peak and actual limit. |
| `rejected` | Connections refused by the listener cap in the interval. These are the same events as the `listener_max_connections` failure counter; do not add the two counts together. |
| `sustainedHighUtilization` | True when `peakUtilization` is at least 0.8 in two consecutive intervals. The warning line repeats while this remains true. |
| `intervalMs` | Diagnostics interval length in milliseconds (60000 by default). |
| `endedAt` | Interval end time from the proxy, ISO-8601 with millisecond precision. |

The warning thresholds are `EGRESS_CAPACITY_WARNING_UTILIZATION` (0.8) and
`EGRESS_CAPACITY_WARNING_INTERVALS` (2) in
`services/sandbox-egress/src/egress-diagnostics.ts`. At the default 60 second interval, the
warning needs two minutes at 80% peak utilization. It resets when an interval stays below the
threshold. Two consecutive intervals leave 20% headroom before the listener limit rejects a
connection.

The records carry no hostnames, URLs, addresses, payloads, tokens, or user, organization,
session, allocation or installation identifiers. The values are bounded: one fixed protocol enum,
two capacity entries at most, integers up to 1,000,000, and one boolean. The egress failure
records keep their existing `aws_stack_proxy_egress_failures` and
`aws_stack_proxy_egress_failure` shapes.

## Peak utilization and capacity

Use this query in `cloudflare-logpush` with the time range you want to inspect. It returns one
row per listener per interval, including idle intervals with zeros.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'aws_stack_proxy_listener_capacity'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.logTag) == 'aws_stack_proxy_listener_capacity'
| project eventTime=coalesce(todatetime(r.time), unixtime_milliseconds_todatetime(tolong(Logs.TimestampMs))),
    endedAt=todatetime(r.endedAt), protocol=tostring(r.protocol), limit=tolong(r.limit),
    activeSockets=tolong(r.activeSockets), peakSockets=tolong(r.peakSockets),
    peakUtilization=toreal(r.peakUtilization), rejected=tolong(r.rejected),
    sustainedHighUtilization=tobool(r.sustainedHighUtilization)
| order by eventTime desc
```

For a compact per-listener summary over a window, aggregate the peak instead of averaging
utilization across intervals:

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'aws_stack_proxy_listener_capacity'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.logTag) == 'aws_stack_proxy_listener_capacity'
| summarize intervals=count(), maxPeakUtilization=max(toreal(r.peakUtilization)),
    maxPeakSockets=max(tolong(r.peakSockets)), maxActiveSockets=max(tolong(r.activeSockets)),
    maxLimit=max(tolong(r.limit)), rejected=sum(tolong(r.rejected))
    by protocol=tostring(r.protocol)
```

## Early warning before drops

The proxy already applies the threshold to consecutive intervals and marks the capacity entry.
Alert on the warning log tag so a high-utilization condition is visible before the listener cap
starts rejecting connections.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'aws_stack_proxy_listener_capacity_warning'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.logTag) == 'aws_stack_proxy_listener_capacity_warning'
| summarize warnings=count(), lastSeen=max(coalesce(todatetime(r.time), unixtime_milliseconds_todatetime(tolong(Logs.TimestampMs)))),
    maxPeakUtilization=max(toreal(r.peakUtilization)), maxPeakSockets=max(tolong(r.peakSockets)),
    maxActiveSockets=max(tolong(r.activeSockets)), limit=take_any(tolong(r.limit))
    by protocol=tostring(r.protocol)
```

The warning is informational until `rejected` becomes nonzero. A rejection at the listener cap
is still reported separately under `aws_stack_proxy_egress_failures` with
`reason: listener_max_connections`; the `rejected` field mirrors the same events and is not a
second count.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'aws_stack_proxy_egress_failures'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.logTag) == 'aws_stack_proxy_egress_failures'
    and tostring(r.reason) == 'listener_max_connections'
| summarize rejected=sum(tolong(r.count)), intervals=count()
    by protocol=tostring(r.protocol)
```

## Compatibility and rollout

Capacity entries arrive only from a protocol 5 stack proxy. A Worker that accepts protocol 5
still accepts protocol 4 diagnostics without capacity entries, and protocol 4 proxies keep
working without capacity visibility. A protocol 5 proxy requires the Worker rollout first;
see the rollout order in [aws-byoc.md](aws-byoc.md#rollout-order). Retained intervals that were
flushed while the Worker link was down are replayed after reconnect, up to ten intervals, so an
outage can delay a capacity line but does not turn the missing interval into a zero.

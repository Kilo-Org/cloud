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

Both queries are fleet-wide in scope: Worker capacity records intentionally carry no stack,
installation or instance identity, so all reporting stacks' records are included. The first query
does not aggregate across stacks; each row is one stack's listener interval. The summary query
aggregates rows across stacks by protocol and listener limit. Use the proxy journal on the stack
you operate to inspect one stack.

Use this query in `cloudflare-logpush` with the time range you want to inspect. It includes idle
intervals with zeros.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'aws_stack_proxy_listener_capacity'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.logTag) == 'aws_stack_proxy_listener_capacity'
| project eventTime=coalesce(todatetime(r.time), unixtime_milliseconds_todatetime(tolong(Logs.TimestampMs))),
    endedAt=todatetime(r.endedAt), protocol=tostring(r.protocol), listenerLimit=tolong(r["limit"]),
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
    rejected=sum(tolong(r.rejected))
    by protocol=tostring(r.protocol), listenerLimit=tolong(r["limit"])
```

## Fleet-wide early warning before drops

The proxy already applies the threshold to consecutive intervals and marks the capacity entry.
Alert on the warning log tag so a high-utilization condition is visible before the listener cap
starts rejecting connections. This alert is fleet-wide: Worker records intentionally carry no
stack, installation or instance identifier, so the summary aggregates every reporting stack with
the same protocol and listener limit. It proves that at least one stack is under sustained
pressure, not which stack.

Freshness uses the proxy's `endedAt`, not Worker receipt time. Retained diagnostics can be
replayed after reconnect, so `r.time` and Logpush `_time` record when the Worker logged the line,
not when the proxy interval ended. Keep only intervals whose `endedAt` is inside the freshness
window so a replayed warning does not alert as current.

```apl
['cloudflare-logpush']
| where ScriptName == 'cloud-agent-next'
| where tostring(Logs) has_cs 'aws_stack_proxy_listener_capacity_warning'
| project Logs
| mv-expand Logs
| extend r = parse_json(tostring(Logs.Message[0]))
| where tostring(r.logTag) == 'aws_stack_proxy_listener_capacity_warning'
| extend endedAt = todatetime(r.endedAt)
| where endedAt >= ago(15m)
| summarize warnings=count(), lastEndedAt=max(endedAt),
    maxPeakUtilization=max(toreal(r.peakUtilization)), maxPeakSockets=max(tolong(r.peakSockets)),
    maxActiveSockets=max(tolong(r.activeSockets))
    by protocol=tostring(r.protocol), listenerLimit=tolong(r["limit"])
```

Replace `15m` with the alert freshness window you use. Choose a window that covers at least a
few diagnostics intervals so a delayed sample still alerts, while older replays are excluded. To
check the filter, run the query with a fresh sample whose `endedAt` is inside the window and a
replayed sample whose `endedAt` is before it; only the fresh sample must appear.

Act on the warning before drops; do not wait for `rejected` to become nonzero. A returned row
means at least one stack has reached the sustained utilization threshold. Confirm current
pressure on the stack you operate by reading its proxy VM journal for
`aws_stack_proxy_listener_capacity_warning` lines: the proxy repeats the event while sustained
with the same bounded `protocol`, `limit`, `activeSockets`, `peakSockets`, `peakUtilization` and
`rejected` fields. Compare `peakSockets` with `limit` and `activeSockets` with the current
connections, then reduce connection use on that stack before the listener reaches its limit:
stop or pace sandboxes that open many connections, finish or throttle catalog and Git work that
holds sockets, and raise the listener limit through the normal release if the stack needs more
capacity. The Worker logs cannot name the affected stack, so the local journal is the attribution
surface.

A rejection at the listener cap is still reported separately under
`aws_stack_proxy_egress_failures` with `reason: listener_max_connections`; the `rejected` field
mirrors the same events and is not a second count. This rejection summary is also fleet-wide by
protocol.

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

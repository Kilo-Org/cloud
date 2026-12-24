# Auto Routing Settings Inheritance

Platform routers (`kilo-auto/efficient` and `kilo-auto/frontier`) use the request's
organization mode when present, then the requesting user's personal mode, then the platform
default (`cost_per_accuracy`). A request without organization context does not read an
organization mode. Reads can briefly use an isolate cache; a failed or invalid saved mode is
treated as unset.

| Organization context | Organization mode | Personal mode | Mode used |
|---|---|---|---|
| No | Not read | Not set | `cost_per_accuracy` (default) |
| No | Not read | `best_accuracy` | `best_accuracy` |
| Yes | Not set | Not set | `cost_per_accuracy` (default) |
| Yes | Not set | `best_accuracy` | `best_accuracy` |
| Yes | `cheapest` | Not set | `cheapest` |
| Yes | `cheapest` | `best_accuracy` | `cheapest` |
| Yes | Read failed | `best_accuracy` | `best_accuracy` |
| Yes | Read failed | Read failed or not set | `cost_per_accuracy` (default) |

## Auto Small model

`kilo-auto/small` uses the same order for its model override: the request's organization, then the
requesting user, then the default. "Default" is stored as no override and means the ordered list in
`AUTO_SMALL_TARGET_MODELS`, which can change without a migration. An organization bot key has no
personal override.

| Organization context | Organization model | Personal model | Model used |
|---|---|---|---|
| No | Not read | Not set | First admitted model of the default list |
| No | Not read | `B` | `B` |
| Yes | Not set | Not set | First admitted model of the default list |
| Yes | Not set | `B` | `B` |
| Yes | `A` | Any | `A` |
| Any | Read failed | Any | None; the request gets a retryable 503 |

The organization value is `organizations.settings.auto_small_model`; the personal value is
`user_model_preferences.auto_small_model`. Saving requires a concrete model in the owner's catalog.
A `~latest` alias is allowed, stored as chosen and resolved on each request. A personal model still
has to pass the organization's policies in organization context. An override that is later blocked,
unavailable or unaffordable is refused, not replaced. The edit roles below apply.

## Routers

| Model ID | Router kind | Owner |
|---|---|---|
| `kilo-auto/efficient`, `kilo-auto/frontier` | Platform router | Kilo |
| `kilo-auto/custom/<slug>` | Custom router | Authenticated user |
| `kilo-auto/custom/org/<slug>` | Custom router | Request organization |

| Setting | Platform router | Custom router |
|---|---|---|
| Pool | Published Efficient or Frontier pool | Router's saved entries (1–20) |
| Mode | Organization, personal, then `cost_per_accuracy` | Router's required saved mode |
| Default model | Platform behavior | Router's `default_entry_key`; null decisions try it, then other usable entries in saved order |
| Benchmark dataset and routing thresholds | Platform tier | Router's Benchmark difficulty (`base_router`) |
| Organization model policy | Filters candidates in organization context | Filters gateway candidates in organization context, including on a personal router |

Custom routers do not inherit platform modes or pool membership. The base tier supplies benchmark
configuration and measurements for ordinary gateway entries; client entries use owner-scoped
measurements. Organization context also determines gateway usage policy and payer: a personal
router remains personal in an organization, while gateway inference is billed to that request's
organization. An organization router resolves only in its own organization context. Request
admission checks the applicable payer balance; interactive organization credentials must also
satisfy the live organization SSO policy.

Organization owners, admins, and billing managers can edit organization modes and routers; other
authorized members can read and use them. Those roles in a live parent organization can also edit
a child's routing settings through shared access. Writes require an active subscription or trial.
Guarded staff access still applies. Personal routers are editable by their owner.

**Example.** Organization A has platform mode `cheapest` and an organization custom router with
`base_router = frontier`, `mode = best_accuracy`, and a saved pool. The custom router uses its own
mode and pool with Frontier benchmark settings; organization policy filters its gateway entries.
Gateway inference uses Organization A as payer. The platform `cheapest` mode does not affect this
custom router.

See [ADR 0005](./adr/0005-custom-auto-routers.md) for custom-router behavior and [the routing
mode tests](../services/auto-routing/src/routing-mode.test.ts) and [custom-router tests](../services/auto-routing/src/custom-router.test.ts).

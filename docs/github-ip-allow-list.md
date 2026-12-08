# GitHub IP allow lists with Kilo fixed egress

Kilo can send its server-side GitHub calls from fixed public IPv4 addresses. A GitHub
Enterprise Cloud organization that uses an IP allow list can allow those addresses instead
of the public ranges of Cloudflare and Vercel.

This guide covers the two address sets, the customer steps, the flows that the feature
covers, and the v1 limits.

## The two address sets

| Set | Addresses | Where it comes from | What it covers |
|:---|:---|:---|:---|
| Kilo shared egress | Two addresses, `EgressAddressA` and `EgressAddressB` | The `github-egress` CloudFormation stack outputs | GitHub App installation-token calls from Kilo servers |
| AWS compute stack | One IPv4 address, the stack Elastic IP | Copy the **Egress IP** shown in Kilo Cloud Agent compute settings. Kilo resolves the stack's `EgressAllocationId` allocation and displays the address. | All network egress from your AWS Cloud Agent sandboxes, Git included |

The shared egress sends traffic through both Availability Zones at the same time, with one
NAT gateway per zone. Both addresses are required during normal operation. If one address
is not allowed, calls that leave through it are refused even when both zones are healthy.

The egress uses IPv4 only. Add IPv4 entries. GitHub is rolling out IPv6, but this feature
does not provide IPv6 egress addresses.

This guide uses `203.0.113.10` and `203.0.113.11` as placeholders for the shared pair, and
`198.51.100.10` as the placeholder for the compute stack address. The deployment owns the
real values. Read the shared pair from the stack outputs. Copy the compute address from the
**Egress IP** field in Kilo compute settings; do not use the `EgressAllocationId` value.
Do not copy the placeholders.

## What the feature covers

For an enrolled Kilo organization, Kilo sends GitHub App installation-token calls through
the shared egress. The feature is limited to GitHub App installation tokens. This covers
the web application, the GitHub token service, the Cloud Agent hosted-workspace
pull-request read, Cloudflare Security Sync, and Security Auto Analysis.

The feature does not cover these flows:

- **User-token calls.** GitHub App IP inheritance does not apply to user-to-server tokens,
  and Kilo keeps these calls on the direct path in v1. Under an allow list, a user-token
  flow, such as mobile pull-request review or a user-authorized session, needs a manual
  entry for its direct caller address or range. This feature does not fix that address, so
  it does not make those flows work with a strict allow list. This is a v1 limit.
- **Personal GitHub App installations.** A user-account installation has no Kilo
  organization to enroll, so it stays on the direct path.
- **Repository archives from Cloud Agent sandboxes.** Tarball and zipball requests use
  the compute provider's egress. The shared addresses do not cover these downloads.
- **SSH git remotes from Cloud Agent sandboxes.** Managed HTTPS Git is covered on AWS
  compute. SSH remotes are not intercepted.

## The two GitHub Apps

Kilo owns two GitHub Apps, `kiloconnect` and `kiloconnect-lite`. Kilo adds both shared
egress addresses to the IP allow list of both apps. You do not edit these lists; Kilo owns
both apps. An organization inherits the list of each app that it installs when the
inheritance setting is on.

The app allow list covers the app's own requests, including the installation-token mint,
and the installation-token calls that back the covered flows. It does not allow a GitHub
user who connects from the same address. That is why user-token flows need a manual entry.
On the inheritance path, both the app list and the organization setting are required. If
either is missing, GitHub refuses the installation-token call with an IP allow list error.

## Customer steps

1. Confirm that the GitHub organization uses
   [GitHub Enterprise Cloud](https://docs.github.com/en/enterprise-cloud@latest/admin/overview/setting-up-a-trial-of-github-enterprise-cloud).
   IP allow lists are not available on other GitHub plans.
2. In the organization settings, open **Security** > **Authentication security** >
   **IP allow list**.
3. Select **Enable IP allow list configuration for installed GitHub Apps**, then
   **Save**. This adds the addresses from each installed Kilo app to the organization
   allow list. GitHub shows them as "Managed by kiloconnect GitHub App" and "Managed by
   kiloconnect-lite GitHub App". You cannot edit or delete these entries. See
   [Allowing access by GitHub Apps](https://docs.github.com/en/enterprise-cloud@latest/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/managing-allowed-ip-addresses-for-your-organization#allowing-access-by-github-apps).
4. If you use AWS compute for Cloud Agent sessions, copy the **Egress IP** shown in the
   Kilo Cloud Agent compute settings and add it to the organization allow list. This
   address is not on the GitHub Apps, so inheritance does not add it. If your account has
   more than one AWS compute stack, add the **Egress IP** of each stack that runs Cloud
   Agent sessions.
5. Ask Kilo to enroll your Kilo organization for the shared egress. Wait for Kilo to
   confirm that enrollment is live. Until then, Kilo keeps installation-token calls on the
   direct path, and GitHub can still refuse them.
6. Wait a few minutes. GitHub caches allow-list changes.

## Cloud Agent compute

For an organization with an IP allow list, use AWS compute for Cloud Agent sessions. The
AWS stack sends all sandbox traffic, Git included, through its proxy and the stack Elastic
IP. Add that address to the organization allow list.

The Cloud Agent hosted-workspace pull-request read can use shared egress. Git and GitHub
API requests from a sandbox use the compute provider's egress. Cloudflare container
sessions do not support Git under an IP allow list in v1. Use AWS compute for sessions
that need an allow-listed sandbox address.

## Kilo operator steps

1. Apply the egress stack and record the `EgressAddressA` and `EgressAddressB` outputs.
   See [Deploy the GitHub egress stack](../services/github-egress/deploy/aws/README.md).
2. Add both addresses to the IP allow list of both GitHub Apps, `kiloconnect` and
   `kiloconnect-lite`. If one app's list is missing an address, organizations that
   installed that app are refused.
3. Set `GITHUB_EGRESS_ORG_IDS` in every workload that makes GitHub installation-token
   calls: the web application, `git-token-service`, `cloud-agent-next`, Cloudflare
   Security Sync, and Security Auto Analysis.
4. Set `GITHUB_EGRESS_ORIGIN` in the same workloads. A call for an enrolled organization
   fails closed when the origin is unset or invalid. It never falls back to the direct
   path.
5. Enroll a Kilo organization only after its GitHub organization has the inheritance
   setting on, and, for AWS compute, after the stack **Egress IP** is on the allow list.

`GITHUB_EGRESS_ORG_IDS` is a comma-separated list of Kilo organization UUIDs. Entries are
exact; surrounding whitespace is trimmed; there is no wildcard. Unset or blank keeps every
organization on the direct path. Use placeholders like these in deployment notes:

```sh
GITHUB_EGRESS_ORG_IDS=00000000-0000-4000-8000-000000000001,00000000-0000-4000-8000-000000000002
GITHUB_EGRESS_ORIGIN=https://egress.example.com
```

An installation uses the shared route when at least one Kilo organization that owns it is
listed. An unknown, unlisted, or personal installation stays direct. Cloud Agent uses the
token service route for a managed session and the workspace organization for its hosted
pull-request read.

There is no customer setting and no admin mutation for this enrollment. Only a Kilo
operator changes it. To enroll or remove an organization, change `GITHUB_EGRESS_ORG_IDS`
and deploy the workloads.

For production, set `GITHUB_EGRESS_ORG_IDS` as a Text variable in Cloudflare for
`git-token-service`, `cloud-agent-next`, `cloudflare-security-sync`, and
`security-auto-analysis`. Wrangler sets the origin and retains dashboard variables
omitted from its configuration. Set both variables in Vercel for the production web app.

## Troubleshooting

A `403` response whose message says the organization has an IP allow list enabled means
that GitHub did not accept the caller's source address. Check these items in order:

- The organization has **Enable IP allow list configuration for installed GitHub Apps**
  on.
- Both shared egress addresses are in the IP allow list of both GitHub Apps.
- The Kilo organization is in `GITHUB_EGRESS_ORG_IDS` in the workload that made the call.
- For a Git operation in an AWS Cloud Agent sandbox, the stack **Egress IP** is in the
  organization allow list.
- The session uses AWS compute, not Cloudflare compute, when Git must work under an allow
  list.
- `GITHUB_EGRESS_ORIGIN` is set and valid in the workload that made the call.

## Known limits

- IP allow lists are a GitHub Enterprise Cloud feature.
- The shared egress is IPv4 only.
- The shared pair is common to every enrolled organization. A dedicated address per
  organization is not part of v1.
- User-token flows stay direct and need a manual entry, as described above.
- Cloudflare container Git stays direct and is not supported under an allow list in v1.
- If an egress stack replacement creates new addresses, Kilo must add the new addresses to
  both GitHub Apps. To reuse the earlier addresses, follow the
  [retained address import procedure](../services/github-egress/deploy/aws/README.md#retained-addresses).

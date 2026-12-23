# Exhaustive Cloudflare Queues across Kilo-Org/cloud Workers (48 production queues incl. DLQs).
# Every queue MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  production_queues = toset([
    # audit-relay
    "kilo-audit",
    "kilo-audit-dlq",
    "kilo-audit-uts",
    "kilo-audit-uts-dlq",
    "kilo-audit-internal-read-proxy",
    "kilo-audit-internal-read-proxy-dlq",
    # auto-routing-benchmark
    "auto-routing-benchmark-jobs",
    "auto-routing-benchmark-dlq",
    # cloud-agent-next
    "cloud-agent-next-callback-queue",
    "cloud-agent-next-callback-queue-dlq",
    "cloud-agent-next-report-queue",
    "cloud-agent-next-report-queue-dlq",
    # gmail-push
    "gmail-push-notifications",
    # kiloclaw
    "kiloclaw-snapshot-restore",
    "kiloclaw-snapshot-restore-dlq",
    "kiloclaw-billing-lifecycle",
    "kiloclaw-billing-lifecycle-dlq",
    "kiloclaw-inbound-email",
    "kiloclaw-inbound-email-dlq",
    # notifications
    "notifications-receipts",
    "notifications-receipts-dlq",
    # security-auto-analysis
    "security-auto-analysis-owner-queue",
    "security-auto-analysis-owner-dlq",
    "security-auto-analysis-callback-queue",
    "security-auto-analysis-callback-dlq",
    "security-manual-analysis-command-queue",
    "security-manual-analysis-command-dlq",
    "security-remediation-attempt-queue",
    "security-remediation-attempt-dlq",
    "security-remediation-command-queue",
    "security-remediation-command-dlq",
    "security-remediation-callback-queue",
    "security-remediation-callback-dlq",
    # security-sync
    "security-sync-jobs",
    "security-sync-jobs-dlq",
    "security-dismiss-jobs",
    "security-dismiss-jobs-dlq",
    # session-ingest
    "session-ingest-processing",
    "session-ingest-dlq",
    # usage-ingest
    "usage-ingest-processing-eu",
    "usage-ingest-processing-dlq-eu",
    "usage-ingest-processing",
    "usage-ingest-processing-dlq",
    "usage-ingest-enkrypt-eu",
    "usage-ingest-enkrypt-dlq-eu",
    # user-data-export
    "user-data-export",
    "user-data-export-dlq",
    # webhook-agent-ingest
    "webhook-delivery",
  ])
}

resource "cloudflare_queue" "all" {
  for_each   = local.production_queues
  account_id = var.cloudflare_account_id
  queue_name = each.value

  lifecycle {
    prevent_destroy = true
  }
}

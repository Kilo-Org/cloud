# Exhaustive Cloudflare Queues across account e115e769bcdd4c3d66af59d3332cb394.
# Every queue is imported by its live Cloudflare UUID and keeps `lifecycle { prevent_destroy = true }`.

locals {
  production_queues = {
    # audit-relay
    "kilo-audit"                         = "5dbaffee64974418bd524357a4293355"
    "kilo-audit-dlq"                     = "99758b073a5d42cbaff413c3885b15c0"
    "kilo-audit-uts"                     = "c14d3c3c076a4361afc134d5acac68f7"
    "kilo-audit-uts-dlq"                 = "688ec31aacd4409cb8dfbcff36921d06"
    "kilo-audit-internal-read-proxy"     = "e9a967839ad74280a4924701ab550b2c"
    "kilo-audit-internal-read-proxy-dlq" = "5527aa0deec043659cfcc86772944bbd"
    # auto-routing-benchmark
    "auto-routing-benchmark-jobs" = "f8fd477667f64131af07c1694316abec"
    "auto-routing-benchmark-dlq"  = "843558a06cb24b78a5be5a07df53431a"
    # cloud-agent-next
    "cloud-agent-next-callback-queue"     = "84cf7bcfd8954da5bce684094b5aab79"
    "cloud-agent-next-callback-queue-dlq" = "f3fd329f3f13476d99753e8c8df75ab3"
    "cloud-agent-next-report-queue"       = "529f73654eeb4c5aa249763ebcf87720"
    "cloud-agent-next-report-queue-dlq"   = "2dc0690b89c94fcd85f130d1cfed501c"
    # gmail-push
    "gmail-push-notifications" = "93de3bf99c4d461894e29f16b3191d41"
    # kiloclaw
    "kiloclaw-snapshot-restore"      = "9ebb8584614146bb959373ee3810dae7"
    "kiloclaw-snapshot-restore-dlq"  = "70a8ce6b2e5b4a1b93738482db2579fa"
    "kiloclaw-billing-lifecycle"     = "563fcb881a8944f9a29ab2f406fb4977"
    "kiloclaw-billing-lifecycle-dlq" = "ded7ea9bfcf04ebc916b9f3c75d1d6c9"
    "kiloclaw-inbound-email"         = "9244ecccc123478abe8575b49305832a"
    "kiloclaw-inbound-email-dlq"     = "4d4a748289eb449384da0b42ac04b2be"
    # notifications
    "notifications-receipts"     = "3391686388ba45bb9a197b61fe8af89c"
    "notifications-receipts-dlq" = "3abd73ddc1f54ae29d2fabc3988cdd68"
    # security-auto-analysis
    "security-auto-analysis-owner-queue"     = "50b102d75dc74540a05588b8af5fdd93"
    "security-auto-analysis-owner-dlq"       = "db1399d8dbf342fcbf95cdb099516fcc"
    "security-auto-analysis-callback-queue"  = "0a52c66ec4334202a5ae9b3b356c73da"
    "security-auto-analysis-callback-dlq"    = "64c5603af52d430b83e84f1ff0597581"
    "security-manual-analysis-command-queue" = "9f7c07794a4b4846ade5ad815a7e2ba9"
    "security-manual-analysis-command-dlq"   = "57ec0b55145b48f9b30744beeb368173"
    "security-remediation-attempt-queue"     = "f00536e0f99243a9b050a0a6882f7199"
    "security-remediation-attempt-dlq"       = "74a69847fe92462eb615a708e362a7ac"
    "security-remediation-command-queue"     = "10b452b8f5964599aa0ff488a611fc7c"
    "security-remediation-command-dlq"       = "268d55750392469090ed8d51b0e6b871"
    "security-remediation-callback-queue"    = "8ff4d89d910d4bc1b843d46ff036ed1f"
    "security-remediation-callback-dlq"      = "9a9b52074cb349d39c4a0f3339591157"
    # security-sync
    "security-sync-jobs"        = "22e531d4bbb04410a9d1280e2c744c92"
    "security-sync-jobs-dlq"    = "f1cc14d835014f5196dc31d916eeb7f1"
    "security-dismiss-jobs"     = "f6791a5afcb34bcbb3d9c59cef613c7f"
    "security-dismiss-jobs-dlq" = "33d59b98a91941a7b9aa159b512226ea"
    # session-ingest
    "session-ingest-processing" = "965459cfc1a349c190bb813855a65b02"
    "session-ingest-dlq"        = "e54947371a3845e2aef3109a7946d304"
    # usage-ingest
    "usage-ingest-processing-eu"     = "908c4aca93ba48c6a1f057c18fa6c52a"
    "usage-ingest-processing-dlq-eu" = "55cd876f8e2643ae8117ff8114455c9f"
    "usage-ingest-processing"        = "08c5178855d440d78d9dbf51570212e3"
    "usage-ingest-processing-dlq"    = "220c8a42669d4e369e2712b716621a35"
    "usage-ingest-enkrypt-eu"        = "a8b6a9f64eee4176ad65acb82123739d"
    "usage-ingest-enkrypt-dlq-eu"    = "4b5d1a4c748848c5b1c7a800ff3a1e63"
    # user-data-export
    "user-data-export"     = "05b89901d7c84913abb4b39484f38bea"
    "user-data-export-dlq" = "ed50bd503aed4fa3af6480f4d3634c58"
    # webhook-agent-ingest
    "webhook-delivery" = "c311d2d3eb164eb590bc158cc45608a9"
    # additional live account queues (legacy / cross-service)
    "cloud-agent-callback-queue"            = "6e58149b4e5d460695858d25722cbf6c"
    "cloud-agent-executions"                = "6263fe469dd04941b8bdf0992978abb4"
    "cloud-agent-executions-dlq"            = "1a2365a852a4412b92fa905620989541"
    "customer-support-bot-queue"            = "c12763a242ca41f0959783f36e2c25a8"
    "customer-support-bot-queue-dlq"        = "8ea611ccd41e415ca72552ce2b2fc399"
    "kilo-chat-webhooks"                    = "3325ce4154514911b2b95c9fe4250737"
    "kiloclaw-billing-trial-inactivity"     = "4c39155872ba4ff68905a7575384359e"
    "kiloclaw-billing-trial-inactivity-dlq" = "d2aac136b27b4574ac3b89148ba7520f"
    "llm-gateway-background-tasks"          = "f40f67ebde5543ff8555703600635118"
    "llm-gateway-background-tasks-dlq"      = "958133d2dd114c7496ff3a53a4322193"
    "supermassive-black-hole-scrub"         = "63ed9b3e8df04b2e8a0e34f6388a440d"
    "factory-dispatch"                      = "c66cc27a9f0646b4a9bd292b9eef3347"
  }
}

variable "queue_settings" {
  type     = map(object({ delivery_delay = number, message_retention_period = number }))
  nullable = false
  validation {
    condition = (
      toset(keys(var.queue_settings)) == toset(keys(local.production_queues)) &&
      alltrue([for name, s in var.queue_settings :
        (!startswith(name, "kilo-audit") || s.delivery_delay == 0) &&
        s.delivery_delay == floor(s.delivery_delay) && s.delivery_delay >= 0 && s.delivery_delay <= 43200 &&
        s.message_retention_period == floor(s.message_retention_period) && s.message_retention_period >= 60 && s.message_retention_period <= 1209600
      ])
    )
    error_message = "Set whole seconds for each queue: delay 0–43200 (zero for kilo-audit queues) and retention 60–1209600."
  }
}

import {
  for_each = local.production_queues
  to       = cloudflare_queue.all[each.key]
  id       = "${var.cloudflare_account_id}/${each.value}"
}

resource "cloudflare_queue" "all" {
  for_each     = local.production_queues
  account_id   = var.cloudflare_account_id
  queue_name   = each.key
  jurisdiction = endswith(each.key, "-eu") ? "eu" : null

  settings = merge(var.queue_settings[each.key], { delivery_paused = false })

  lifecycle {
    prevent_destroy = true
    # Cloudflare can omit the pause status, and pausing delivery is an incident action.
    ignore_changes = [settings.delivery_paused]
    postcondition {
      condition     = self.id == each.value
      error_message = "Queue ID does not match the declared inventory. Check the state binding."
    }
  }
}

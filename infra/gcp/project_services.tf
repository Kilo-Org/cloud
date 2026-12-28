# Project APIs not managed by kilo-workflow's Pulumi bootstrap.
locals {
  unowned_enabled_apis = toset([
    "aiplatform.googleapis.com",
    "analyticshub.googleapis.com",
    "apphub.googleapis.com",
    "appoptimize.googleapis.com",
    "apptopology.googleapis.com",
    "backupdr.googleapis.com",
    "batch.googleapis.com",
    "bigquery.googleapis.com",
    "bigqueryconnection.googleapis.com",
    "bigquerydatapolicy.googleapis.com",
    "bigquerymigration.googleapis.com",
    "bigqueryreservation.googleapis.com",
    "bigquerystorage.googleapis.com",
    "cloudaicompanion.googleapis.com",
    "cloudapis.googleapis.com",
    "cloudasset.googleapis.com",
    "cloudbilling.googleapis.com",
    "cloudbuild.googleapis.com",
    "cloudfunctions.googleapis.com",
    "cloudtrace.googleapis.com",
    "containerregistry.googleapis.com",
    "dataform.googleapis.com",
    "dataplex.googleapis.com",
    "datastore.googleapis.com",
    "designcenter.googleapis.com",
    "devicerun.googleapis.com",
    "devicestreaming.googleapis.com",
    "firebase.googleapis.com",
    "firebaseappcheck.googleapis.com",
    "geminicloudassist.googleapis.com",
    "geminidataanalytics.googleapis.com",
    "generativelanguage.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "networkmanagement.googleapis.com",
    "osconfig.googleapis.com",
    "oslogin.googleapis.com",
    "privilegedaccessmanager.googleapis.com",
    "pubsub.googleapis.com",
    "recommender.googleapis.com",
    "searchconsole.googleapis.com",
    "secretmanager.googleapis.com",
    "servicemanagement.googleapis.com",
    "servicenetworking.googleapis.com",
    "serviceusage.googleapis.com",
    "source.googleapis.com",
    "sql-component.googleapis.com",
    "storage-api.googleapis.com",
    "storage-component.googleapis.com",
    "sts.googleapis.com",
    "telemetry.googleapis.com",
    "testing.googleapis.com",
  ])
}

import {
  for_each = local.unowned_enabled_apis
  to       = google_project_service.unowned[each.key]
  id       = "kilocode/${each.key}"
}

resource "google_project_service" "unowned" {
  for_each                   = local.unowned_enabled_apis
  project                    = "kilocode"
  service                    = each.key
  disable_dependent_services = false
  disable_on_destroy         = false

  lifecycle {
    prevent_destroy = true
    # Import leaves these provider-only flags null; ignoring them avoids a permanent update.
    ignore_changes = [disable_on_destroy, disable_dependent_services]
  }
}

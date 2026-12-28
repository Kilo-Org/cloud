# Custom project IAM roles not managed by kilo-workflow's Pulumi bootstrap.
locals {
  unowned_custom_roles = {
    github_relay_project_metadata_reader = {
      role_id     = "githubRelayProjectMetadataReader"
      title       = "GitHub Relay Project Metadata Reader"
      description = "Read-only compute.projects.get needed by gcloud compute ssh/scp for OS Login on github-relay"
      permissions = ["compute.projects.get"]
    }
  }
}

import {
  for_each = local.unowned_custom_roles
  to       = google_project_iam_custom_role.unowned[each.key]
  id       = "projects/kilocode/roles/${each.value.role_id}"
}

resource "google_project_iam_custom_role" "unowned" {
  for_each    = local.unowned_custom_roles
  project     = "kilocode"
  role_id     = each.value.role_id
  title       = each.value.title
  description = each.value.description
  permissions = each.value.permissions
  stage       = "GA"

  lifecycle {
    prevent_destroy = true
  }
}

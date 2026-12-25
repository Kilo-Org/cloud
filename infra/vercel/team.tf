# Team settings.

import {
  to = vercel_team_config.kilocode
  id = var.vercel_team_id
}

resource "vercel_team_config" "kilocode" {
  id   = var.vercel_team_id
  name = "Kilo Code"
  slug = "kilocode"

  remote_caching = {
    enabled = true
  }

  saml = {
    enforced = true
  }

  lifecycle {
    prevent_destroy = true
    # Ignored like the access settings of every project; omitting it alone plans an update.
    ignore_changes = [default_deployment_protection]
  }
}

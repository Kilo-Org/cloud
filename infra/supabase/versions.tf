terraform {
  required_version = ">= 1.9.0, < 2.0.0"

  backend "gcs" {
    bucket = "kilo-cloud-opentofu-state"
    prefix = "supabase/v1"
  }

  encryption {
    key_provider "gcp_kms" "state" {
      kms_encryption_key = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac/cryptoKeys/state"
      key_length         = 32
    }

    method "aes_gcm" "state" {
      keys = key_provider.gcp_kms.state
    }

    state {
      method   = method.aes_gcm.state
      enforced = true
    }

    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }

  required_providers {
    supabase = {
      source  = "supabase/supabase"
      version = "~> 1.13"
    }
  }
}

# Reads SUPABASE_ACCESS_TOKEN from environment (minted via STS / Infisical in CI).
provider "supabase" {}

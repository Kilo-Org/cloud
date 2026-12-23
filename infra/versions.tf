terraform {
  required_version = ">= 1.9.0, < 2.0.0"

  backend "gcs" {
    bucket = "kilo-cloud-opentofu-state"
    prefix = "cloud/v1"
  }

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
    vercel = {
      source  = "vercel/vercel"
      version = "~> 2.0"
    }
  }
}

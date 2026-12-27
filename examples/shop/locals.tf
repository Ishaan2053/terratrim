locals {
  # Sized for the 2024 launch.
  api_size = "c6i.4xlarge"

  services = {
    checkout = { port = 8080 }
    search   = { port = 8081 }
  }

  tags = {
    Project     = "shop"
    Environment = var.environment
  }
}

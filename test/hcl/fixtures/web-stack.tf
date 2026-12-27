# A realistic root module.
terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
  backend "s3" {}
}

locals {
  sizes = {
    small : "t3.large", large : "m7g.2xlarge"
    "extra large" = "m7g.4xlarge" // trailing comment
  }
  size   = "m7g.xlarge"
  tags   = merge(var.tags, { Name = "web-${var.env}", Owner = local.owner, })
  owner  = var.owner != null ? var.owner : "platform"
  ratio  = -0.5
  budget = 1.5e3
}

variable instance_type {
  type        = string
  default     = "m7g.2xlarge"
  description = "Say \"when\" \u00e9 \U0001F600, $${literal} and %%{literal}, 100% of $5"
  validation {
    condition     = can(regex("^m7g\\.", var.instance_type)) && length(var.instance_type) > 0
    error_message = "Must be m7g."
  }
}

resource "aws_instance" "web" {
  for_each               = toset(["a", "b"])
  instance_type          = var.instance_type
  ami                    = data.aws_ami.al2023[0].id
  subnet_id              = module.network.private_subnets[each.key].id
  vpc_security_group_ids = [aws_security_group.web.id, aws_security_group.admin.id,]
}

resource "aws_db_instance" "main" { instance_class = "db.m6g.large" }

resource "aws_ebs_volume" "data" {
  count = var.enabled ? 1 : 0
  type  = "gp2"
  size  = 500 /* GiB */
  lifecycle { ignore_changes = [size, tags["Name"]] }
}

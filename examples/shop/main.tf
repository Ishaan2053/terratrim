terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = "us-east-1"
}

data "aws_ami" "linux" {
  most_recent = true
  owners      = ["amazon"]

  filter {
    name   = "name"
    values = ["al2023-ami-*-x86_64"]
  }
}

# One instance per service, all the same size.
module "service" {
  source   = "./modules/service"
  for_each = local.services

  name          = each.key
  port          = each.value.port
  ami           = data.aws_ami.linux.id
  instance_type = var.service_instance_type
}

resource "aws_instance" "api" {
  ami           = data.aws_ami.linux.id
  instance_type = local.api_size

  tags = merge(local.tags, { Name = "shop-api" })
}

resource "aws_instance" "cache" {
  ami           = data.aws_ami.linux.id
  instance_type = "r6i.xlarge"

  tags = merge(local.tags, { Name = "shop-cache" })
}

resource "aws_instance" "reports" {
  ami           = data.aws_ami.linux.id
  instance_type = var.environment == "production" ? "m6i.2xlarge" : "m6i.large"

  tags = merge(local.tags, { Name = "shop-reports" })
}

resource "aws_instance" "ci" {
  ami           = data.aws_ami.linux.id
  instance_type = "m6i.2xlarge"

  tags = merge(local.tags, { Name = "shop-ci" })
}

resource "aws_instance" "bastion" {
  ami           = data.aws_ami.linux.id
  instance_type = "t3.small"

  tags = merge(local.tags, { Name = "shop-bastion" })
}

resource "aws_instance" "legacy" {
  ami           = data.aws_ami.linux.id
  instance_type = "m6i.xlarge"

  tags = merge(local.tags, { Name = "shop-legacy" })

  lifecycle {
    ignore_changes = [instance_type]
  }
}

resource "aws_db_instance" "orders" {
  identifier          = "shop-orders"
  engine              = "postgres"
  engine_version      = "16.4"
  instance_class      = var.orders_db_class
  allocated_storage   = 200
  multi_az            = true
  apply_immediately   = true
  username            = "shop"
  password            = var.orders_db_password
  skip_final_snapshot = false

  tags = local.tags
}

resource "aws_ebs_volume" "uploads" {
  availability_zone = "us-east-1a"
  size              = 2000
  type              = "gp2"
  encrypted         = true

  tags = merge(local.tags, { Name = "shop-uploads" })
}

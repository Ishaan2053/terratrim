resource "aws_instance" "this" {
  ami                    = var.ami
  instance_type          = var.instance_type
  vpc_security_group_ids = [aws_security_group.this.id]

  tags = {
    Name = "shop-${var.name}"
  }
}

resource "aws_security_group" "this" {
  name = "shop-${var.name}"

  ingress {
    from_port   = var.port
    to_port     = var.port
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/16"]
  }
}

output "private_ip" {
  value = aws_instance.this.private_ip
}

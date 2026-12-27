quoted = "a ${ { x = "}" }["x"] } b ${"inner ${"deepest ${var.a}"}"} %{ if var.on ~} on %{~ else } off %{ endif } $"
dollars = "$$$${not} $$ $$% %{ for k, v in var.m }${k}=${v},%{ endfor }"
multi = "${
  var.a
}"
user_data = <<EOF
#!/bin/bash
echo "${var.name}" '$HOME' $(date) "}" \n
%{ for ip in var.ips ~}
server ${ip}
%{ endfor ~}
literal $${x} %%{x}
  EOF is not alone here
  EOF
after = 1
policy = <<-JSON
    {
      "a": "${jsonencode({ b = <<IN
inner ${var.b}
IN
})}"
    }
    JSON
in_call = trimspace(<<-A
  text
  A
)
list = [<<A
one
A
, <<A
A
]

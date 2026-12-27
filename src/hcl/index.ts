import type { HclFile } from './ast.js';
import { Parser } from './parser.js';

export * from './ast.js';

/**
 * Parses a `.tf` or `.tfvars` file. Throws `HclSyntaxError` on the first problem.
 *
 * Choices `ast.ts` leaves open:
 * - Parentheses, a minus sign and `"${x}"` make an expression opaque, even around a single literal or reference.
 * - A reference covers its whole chain, index steps included: `var.sizes[each.key].type` is one `reference` with
 *   `complete: false`, followed in `references` by `each.key`. References are in source order.
 * - Variables declared by a for-expression or `%{ for }` show up as ordinary references (`[for x in y : x.id]` lists
 *   `y` and `x.id`). Their root is never `var`, `local` or `module` unless someone deliberately shadows those.
 * - A block's body range is what lies between the braces. A file's is everything after the byte order mark, if any.
 * - An object key is null when it has to be evaluated: `(var.x)`, `"${var.x}"`, `a.b`, a number.
 * - A number too large for JavaScript is opaque. That includes exponents past two billion, which Terraform rejects.
 * - Columns count UTF-16 units from 1.
 */
export function parseHcl(path: string, text: string): HclFile {
  return { path, text, body: new Parser(path, text).file() };
}

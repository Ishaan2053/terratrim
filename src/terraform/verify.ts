import { Refused } from '../core/refused.js';
import type { SourceEdit } from '../core/types.js';
import type { Body, HclFile } from '../hcl/ast.js';
import { Configuration, findPlace } from './configuration.js';
import type { Draft, Insertion } from './draft.js';
import { applyEdits } from './edit.js';
import { fileSet } from './files.js';
import { resolve } from './follow.js';
import { sameValue } from './literals.js';
import { sourceName } from './root-volume.js';
import { attributeOf } from './syntax.js';
import type { Source } from './var-files.js';

/** Reads the edited files from scratch: each target must be reached, and nothing else may have changed. */
export function verify(
  config: Configuration,
  source: Source,
  group: Draft[],
  edits: SourceEdit[],
  insertions: Insertion[],
): void {
  const changed = applyEdits(source.files, edits);
  const files = fileSet([...source.files, ...changed], source.files);
  const next = new Configuration({ ...source, files }, config.modules);
  const fail = (what: string) => new Refused('untraceable-expression', `The edit could not be verified: ${what}`);

  for (const { recommendation } of group) {
    const { resource } = recommendation;
    const place = findPlace(next, resource);
    for (const change of recommendation.changes) {
      const attribute = attributeOf(place.node, sourceName(resource, change.attribute));
      const literal = attribute && resolve(next, place, attribute);
      if (!literal || literal.value.kind === 'null' || !sameValue(literal.value.value, change.to)) {
        throw fail(`${resource.address} does not end up with ${change.attribute} = ${change.to}`);
      }
    }
  }
  for (const path of changed.keys()) {
    const expected = outline(config.modules.parse(path), edits, insertions);
    const actual = outline(next.modules.parse(path), [], []);
    if (expected.length !== actual.length || expected.some((line, i) => line !== actual[i])) {
      throw fail(`something else in ${path} would change`);
    }
  }
}

/** The structure of a file as a flat list, with planned edits applied to the values they touch. */
function outline(file: HclFile, edits: SourceEdit[], insertions: Insertion[]): string[] {
  const lines: string[] = [];
  // An edit without a length adds lines, which `insertions` describes. The others are in source order.
  const literals = edits.filter((edit) => edit.file === file.path && edit.end > edit.start);
  const visit = (body: Body) => {
    for (const { name, nameRange, value } of body.attributes) {
      let text = '';
      let { start } = value.range;
      for (const edit of literals) {
        if (edit.start < start || edit.end > value.range.end) continue;
        text += file.text.slice(start, edit.start) + edit.replacement;
        start = edit.end;
      }
      lines.push(`${name} = ${text}${file.text.slice(start, value.range.end)}`);
      const added = insertions.find((i) => i.file === file.path && i.after === nameRange.start);
      for (const attribute of added?.attributes ?? []) lines.push(`${attribute.name} = ${attribute.value}`);
    }
    for (const block of body.blocks) {
      lines.push(`${JSON.stringify([block.type, ...block.labels])} {`);
      visit(block.body);
      lines.push('}');
    }
  };
  visit(file.body);
  return lines;
}

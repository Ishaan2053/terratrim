type Value = Html | string | number | readonly Html[];

/** Markup that is safe to send. Only `html` and `trusted` make it. */
export class Html {
  constructor(readonly text: string) {}
}

/** Escapes everything that is put into the template, unless it is `Html` already. */
export function html(strings: TemplateStringsArray, ...values: Value[]): Html {
  return new Html(strings.reduce((text, part, index) => text + render(values[index - 1]!) + part));
}

/** For text of our own that must reach the browser byte for byte, such as a hashed style sheet. */
export const trusted = (text: string): Html => new Html(text);

function render(value: Value): string {
  if (value instanceof Html) return value.text;
  if (typeof value === 'object') return value.map(({ text }) => text).join('');
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

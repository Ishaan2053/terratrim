import { expect, it } from 'vitest';
import { paintDiff, painter, printable, wantsColour, wrap } from '../../src/text/terminal.js';

it('uses colour on a terminal unless told otherwise', () => {
  expect(wantsColour({}, true)).toBe(true);
  expect(wantsColour({}, false)).toBe(false);
  expect(wantsColour({ NO_COLOR: '' }, true)).toBe(true);
  expect(wantsColour({ NO_COLOR: '1', FORCE_COLOR: '1' }, true)).toBe(false);
  expect(wantsColour({ FORCE_COLOR: '1' }, false)).toBe(true);
  expect(wantsColour({ TERM: 'dumb' }, true)).toBe(false);
});

it('wraps at spaces and never splits a long word', () => {
  expect(wrap('aa bb cc dd', 7, '  ')).toBe('aa bb\n  cc dd');
  expect(wrap('module.averylongaddress b', 5)).toBe('module.averylongaddress\nb');
});

it('neutralises escape sequences and hidden characters from other people', () => {
  expect(printable('a\u001b[2Jb\u202ec\td\r\ne')).toBe('a\uFFFD[2Jb\uFFFDc\td\ne');
  expect(paintDiff('+ x = "\u001b]0;evil\u0007"', painter(false))).toBe('+ x = "\uFFFD]0;evil\uFFFD"');
});

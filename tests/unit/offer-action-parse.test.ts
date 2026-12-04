import { describe, it, expect } from 'vitest';
import { extractActionOptions, normalizeOptions, isTodoOption, MAX_OPTION_LENGTH, MAX_TODOS, DONE_BUTTON } from '../../src/offer-action-parse.js';

const block = (lines: string[]) => '```caco-actions\n' + lines.join('\n') + '\n```';

describe('normalizeOptions (shared validation, must match the tool)', () => {
  it('trims, drops blanks, caps to 4, truncates to MAX_OPTION_LENGTH (200)', () => {
    expect(normalizeOptions([' a ', '', '  ', 'b'])).toEqual(['a', 'b']);
    expect(normalizeOptions(['1', '2', '3', '4', '5'])).toEqual(['1', '2', '3', '4']);
    expect(MAX_OPTION_LENGTH).toBe(200);
    // An option under the cap is preserved in full (no 50-char truncation).
    const mid = 'x'.repeat(120);
    expect(normalizeOptions([mid])[0]).toBe(mid);
    // An option over the cap is cut at exactly 200.
    const long = 'y'.repeat(260);
    expect(normalizeOptions([long])[0]).toHaveLength(MAX_OPTION_LENGTH);
  });
});

describe('extractActionOptions', () => {
  it('returns [] for a message with no block', () => {
    expect(extractActionOptions('Just some prose, no actions here.')).toEqual([]);
    expect(extractActionOptions('')).toEqual([]);
  });

  it('extracts a final-trailer block', () => {
    const msg = `Here is the fix.\n\n${block(['Fix the failing test', 'Add a regression test'])}`;
    expect(extractActionOptions(msg)).toEqual(['Fix the failing test', 'Add a regression test']);
  });

  it('allows trailing whitespace/newlines after the block', () => {
    const msg = `Done.\n${block(['Run the tests'])}\n\n  \n`;
    expect(extractActionOptions(msg)).toEqual(['Run the tests']);
  });

  it('does NOT match a caco-actions block quoted mid-message', () => {
    const msg = `For example you could emit:\n\n${block(['Sample option'])}\n\nbut that was just an example.`;
    expect(extractActionOptions(msg)).toEqual([]);
  });

  it('does NOT match actions emitted before more prose', () => {
    const msg = `${block(['Too early'])}\n\nSome trailing explanation that disqualifies it.`;
    expect(extractActionOptions(msg)).toEqual([]);
  });

  it('takes only the final block when an earlier quoted one exists', () => {
    const msg = `Example:\n${block(['quoted one'])}\nNow the real offer:\n${block(['real one', 'real two'])}`;
    expect(extractActionOptions(msg)).toEqual(['real one', 'real two']);
  });

  it('handles CRLF line endings', () => {
    const msg = 'Done.\r\n```caco-actions\r\nFix it\r\nTest it\r\n```';
    expect(extractActionOptions(msg)).toEqual(['Fix it', 'Test it']);
  });

  it('drops blank lines, caps to 4, truncates to 50 (same as the tool)', () => {
    const long = 'y'.repeat(70);
    const msg = block(['  a  ', '', 'b', 'c', 'd', 'e', long]);
    const out = extractActionOptions(msg);
    expect(out.slice(0, 4)).toEqual(['a', 'b', 'c', 'd']);
    expect(out).toHaveLength(4);
  });

  it('yields [] for a block with zero valid (non-blank) lines', () => {
    const msg = `text\n${block(['', '   ', ''])}`;
    expect(extractActionOptions(msg)).toEqual([]);
  });

  it('treats markdown/backticks/pipes in options as literal text', () => {
    const msg = block(['Use `view` not cat', 'Pipe a | b', '**bold** label']);
    expect(extractActionOptions(msg)).toEqual(['Use `view` not cat', 'Pipe a | b', '**bold** label']);
  });

  it('requires an exact caco-actions info string (rejects caco-actionsX)', () => {
    const msg = 'text\n```caco-actions-extra\nNope\n```';
    expect(extractActionOptions(msg)).toEqual([]);
  });

  it('requires the fence at line start (rejects indented/inline)', () => {
    const msg = 'text ```caco-actions\nNope\n```';
    expect(extractActionOptions(msg)).toEqual([]);
  });
});

describe('offer todos (spec-offer-todos A1)', () => {
  it('isTodoOption matches todo: in any case, after leading spaces, and nothing else', () => {
    expect(isTodoOption('todo: approve it')).toBe(true);
    expect(isTodoOption('TODO: approve it')).toBe(true);
    expect(isTodoOption('   Todo:x')).toBe(true);
    expect(isTodoOption('todo approve it')).toBe(false);
    expect(isTodoOption('a todo: inside')).toBe(false);
    expect(isTodoOption('todos: no')).toBe(false);
    expect(isTodoOption('')).toBe(false);
  });

  it('isTodoOption accepts one word between todo and the colon', () => {
    expect(isTodoOption('todo Monday: renew access')).toBe(true);
    expect(isTodoOption('TODO first-thing: sign in')).toBe(true);
    expect(isTodoOption('todo : spaced')).toBe(true);
    expect(isTodoOption('todo on Monday: two words')).toBe(false);
    expect(isTodoOption('todo approve it, then: continue')).toBe(false);
  });

  it('keeps todos with the prefix, todos first then buttons, each in order', () => {
    const out = extractActionOptions(block(['Continue', 'todo: Approve PR 1', 'Check build', 'TODO: Sign in']));
    expect(out).toEqual(['todo: Approve PR 1', 'TODO: Sign in', 'Continue', 'Check build']);
  });

  it('caps todos at 3 and buttons at 4 independently', () => {
    const lines = ['b1', 'todo: t1', 'b2', 'todo: t2', 'b3', 'todo: t3', 'b4', 'todo: t4', 'b5'];
    const out = extractActionOptions(block(lines));
    expect(MAX_TODOS).toBe(3);
    expect(out).toEqual(['todo: t1', 'todo: t2', 'todo: t3', 'b1', 'b2', 'b3', 'b4']);
  });

  it('a todo-only block is kept, with the Done backstop added (A11)', () => {
    expect(extractActionOptions(block(['todo: Approve PR 1']))).toEqual(['todo: Approve PR 1', DONE_BUTTON]);
  });

  it('the backstop fires when every button was dropped, and never doubles (A11)', () => {
    const dropped = extractActionOptions(block(['todo: Sign in', '{"label": "bad\\u0007"}']));
    expect(dropped).toEqual(['todo: Sign in', 'Done, continue']);
    expect(extractActionOptions(block(['todo: Sign in', 'Done, continue']))).toEqual(['todo: Sign in', 'Done, continue']);
    expect(extractActionOptions(block(['todo: Sign in', 'Check build']))).toEqual(['todo: Sign in', 'Check build']);
    expect(extractActionOptions(block(['todo: Approve PR 1']))).toEqual(extractActionOptions(block(['todo: Approve PR 1'])));
    expect(normalizeOptions([])).toEqual([]);
  });

  it('truncates todo lines at the same 200-char cap', () => {
    const out = normalizeOptions(['todo: ' + 'z'.repeat(300)]);
    expect(out[0]).toHaveLength(MAX_OPTION_LENGTH);
    expect(out[0].startsWith('todo: ')).toBe(true);
  });
});

describe('JSON-shaped offers are recovered (spec-offer-todos A9)', () => {
  it('a whole-body JSON array of strings becomes one line each', () => {
    expect(extractActionOptions(block(['["Fix it","todo: Approve PR 2"]']))).toEqual(['todo: Approve PR 2', 'Fix it']);
  });

  it('a multi-line array of objects uses prompt, then text, then label', () => {
    const body = ['[', '{"label": "L", "prompt": "Run tests"},', '{"text": "Add a test"},', '{"label": "Ship it"}', ']'];
    expect(extractActionOptions(block(body))).toEqual(['Run tests', 'Add a test', 'Ship it']);
  });

  it('a single object line becomes its field, alongside plain lines', () => {
    expect(extractActionOptions(block(['{"label": "Fix it", "prompt": "Fix the bug"}', 'Plain line'])))
      .toEqual(['Fix the bug', 'Plain line']);
  });

  it('mixed arrays, non-string arrays and unparseable lines are taken literally', () => {
    expect(extractActionOptions(block(['["a", {"prompt": "b"}]']))).toEqual(['["a", {"prompt": "b"}]']);
    expect(extractActionOptions(block(['[1,2]']))).toEqual(['[1,2]']);
    expect(extractActionOptions(block(['"Quoted but fine', '[not json', '{"prompt": 5}'])))
      .toEqual(['"Quoted but fine', '[not json', '{"prompt": 5}']);
  });

  it('drops recovered strings with control characters', () => {
    expect(extractActionOptions(block(['["ok","bad\\nline","nul\\u0000"]']))).toEqual(['ok']);
    expect(extractActionOptions(block(['{"prompt": "tab\\there"}', 'kept']))).toEqual(['kept']);
  });
});

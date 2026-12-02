// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { isTodoOption, firstPreviewOption, renderTodoLine, todoSegments, TODO_EMOJI } from '../../public/ts/offer-todo.js';
import { buildResponseOptionsHtml } from '../../public/ts/response-option-html.js';

/** spec-offer-todos: the client predicate, preview selector and todo-line renderer. */

function render(line: string): HTMLElement {
  const host = document.createElement('div');
  renderTodoLine(host, line);
  return host;
}
const links = (host: HTMLElement): HTMLAnchorElement[] => [...host.querySelectorAll('a')];

describe('isTodoOption (client mirror)', () => {
  it('matches the server predicate', () => {
    expect(isTodoOption('todo: x')).toBe(true);
    expect(isTodoOption('  TODO:x')).toBe(true);
    expect(isTodoOption('to do: x')).toBe(false);
    expect(TODO_EMOJI).toBe('📋');
  });
});

describe('firstPreviewOption (spec-offer-todos A6)', () => {
  it('prefers the first button over a todo', () => {
    expect(firstPreviewOption(['todo: Sign in', 'Continue', 'Retry'])).toBe('Continue');
  });
  it('falls back to the first todo when there are no buttons', () => {
    expect(firstPreviewOption(['todo: Sign in', 'todo: Approve'])).toBe('todo: Sign in');
  });
  it('is defensive about the shape', () => {
    expect(firstPreviewOption(undefined)).toBeUndefined();
    expect(firstPreviewOption([])).toBeUndefined();
    expect(firstPreviewOption([5, 'ok'])).toBe('ok');
  });
  it('is what every preview call site uses', () => {
    for (const f of ['public/ts/attention-standalone.ts', 'public/ts/portal-pager.ts']) {
      const src = readFileSync(join(process.cwd(), f), 'utf8');
      expect(src, f).toContain('firstPreviewOption(');
      expect(src, f).not.toMatch(/options\[0\]/);
    }
  });
});

describe('renderTodoLine (spec-offer-todos A8)', () => {
  it('turns an https URL into a safe new-tab link', () => {
    const host = render('todo: Approve https://dev.azure.com/o/p/_git/r/pullrequest/5938 today');
    const [a] = links(host);
    expect(a.getAttribute('href')).toBe('https://dev.azure.com/o/p/_git/r/pullrequest/5938');
    expect(a.textContent).toBe('https://dev.azure.com/o/p/_git/r/pullrequest/5938');
    expect(a.target).toBe('_blank');
    expect(a.rel).toBe('noopener noreferrer');
    expect(host.textContent).toBe('todo: Approve https://dev.azure.com/o/p/_git/r/pullrequest/5938 today');
  });

  it('links http and a case-insensitive scheme', () => {
    expect(links(render('todo: see http://x.test/a'))[0].getAttribute('href')).toBe('http://x.test/a');
    expect(links(render('todo: see HTTPS://X.test/a'))[0].getAttribute('href')).toBe('HTTPS://X.test/a');
  });

  it('leaves trailing punctuation as text', () => {
    const host = render('todo: open https://x.test/a/b. Then https://x.test/c?, and (https://x.test/d)!');
    expect(links(host).map(a => a.getAttribute('href'))).toEqual(['https://x.test/a/b', 'https://x.test/c', 'https://x.test/d']);
    expect(host.textContent).toBe('todo: open https://x.test/a/b. Then https://x.test/c?, and (https://x.test/d)!');
  });

  it('keeps a balanced closing bracket', () => {
    expect(links(render('todo: read https://x.test/wiki/Topic_(detail)'))[0].getAttribute('href'))
      .toBe('https://x.test/wiki/Topic_(detail)');
    expect(links(render('todo: [https://x.test/a]'))[0].getAttribute('href')).toBe('https://x.test/a');
  });

  it('leaves javascript:, data: and other schemes as text', () => {
    for (const line of ['todo: javascript:alert(1)', 'todo: data:text/html,<b>x</b>', 'todo: ftp://x.test/a', 'todo: https://']) {
      const host = render(line);
      expect(links(host), line).toHaveLength(0);
      expect(host.textContent).toBe(line);
    }
  });

  it('does not link userinfo or backslashes', () => {
    for (const line of ['todo: https://user:pw@evil.test/x', 'todo: https://user@evil.test', 'todo: https://x.test\\evil.test/a']) {
      expect(links(render(line)), line).toHaveLength(0);
    }
    expect(links(render('todo: https://x.test/a/user@b'))).toHaveLength(1);
  });

  it('does not link a URL running into the end of a line cut at 200 chars', () => {
    const prefix = 'todo: see ';
    const cut = prefix + 'https://x.test/' + 'a'.repeat(200 - prefix.length - 'https://x.test/'.length);
    expect(cut).toHaveLength(200);
    expect(links(render(cut))).toHaveLength(0);
    const short = 'todo: see https://x.test/a';
    expect(links(render(short))).toHaveLength(1);
  });

  it('renders markup in the line as text', () => {
    const line = 'todo: <img src=x onerror="alert(1)"> and <a href="javascript:x">y</a> https://x.test/"onmouseover=1';
    const host = render(line);
    expect(host.querySelector('img')).toBeNull();
    expect(links(host).map(a => a.getAttribute('href'))).toEqual(['https://x.test/']);
    expect(host.textContent).toBe(line);
  });

  it('button text never links', () => {
    const host = document.createElement('div');
    host.innerHTML = buildResponseOptionsHtml(['Open https://x.test/a'], false);
    expect(host.querySelector('a')).toBeNull();
  });

  it('todoSegments splits text and links', () => {
    expect(todoSegments('todo: a https://x.test b')).toEqual([
      { text: 'todo: a ' }, { text: 'https://x.test', href: 'https://x.test' }, { text: ' b' },
    ]);
  });
});

describe('an old-shaped client still works with a todo offer (spec-offer-todos A10)', () => {
  it('renders every line, the todo included, as a stageable button', () => {
    const host = document.createElement('div');
    host.innerHTML = buildResponseOptionsHtml(['todo: Sign in', 'Continue'], false);
    const btns = [...host.querySelectorAll<HTMLButtonElement>('.response-option-btn')];
    expect(btns.map(b => b.dataset.prompt)).toEqual(['todo: Sign in', 'Continue']);
  });
});

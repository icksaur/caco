// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { matchesQuery } from '../../public/ts/pager-filter.js';

/**
 * Drives public/pager.html in a real DOM (spec-pager-freeform).
 *
 * The page is deliberately build-free, so it is not importable — the harness
 * evaluates its inline IIFE instead. Two traps this is shaped around:
 *  - `fetch` must be stubbed BEFORE evaluation, because the IIFE calls poll() at
 *    load.
 *  - the poll re-arms itself on every response, so a stub that always resolves
 *    spins forever. Here a GET parks until the test hands it a view, which makes
 *    each `deliver()` cause exactly one render and leaves exactly one poll
 *    outstanding.
 */
const page = readFileSync(join(process.cwd(), 'public', 'pager.html'), 'utf8');
const bodyHtml = /<body>([\s\S]*?)<script>/.exec(page)![1];
const scriptBody = /<script>([\s\S]*)<\/script>/.exec(page)![1];

interface ParkedPoll { resolve: (r: unknown) => void }
interface PostCall { url: string; body: Record<string, unknown> }

let parked: ParkedPoll[] = [];
let posts: PostCall[] = [];
let postReply: { status: number; error?: string } = { status: 200 };
let parkPosts = false;
let parkedPosts: Array<(r: unknown) => void> = [];
/** The server draft store (/api/sessions/:id/draft), by session id. */
let serverDrafts = new Map<string, string>();
let draftCalls: Array<{ method: string; url: string; body?: string }> = [];
let draftsDown = false;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise(r => setTimeout(r, 0));
};

function boot(): void {
  document.body.innerHTML = bodyHtml;
  parked = [];
  posts = [];
  postReply = { status: 200 };
  parkPosts = false;
  parkedPosts = [];
  serverDrafts = new Map();
  draftCalls = [];
  draftsDown = false;

  globalThis.fetch = ((url: string, opts?: { method?: string; body?: string }) => {
    const draft = /^\/api\/sessions\/([^/]+)\/draft$/.exec(url);
    if (draft) {
      const id = decodeURIComponent(draft[1]);
      const method = opts?.method ?? 'GET';
      draftCalls.push({ method, url, ...(opts?.body !== undefined ? { body: opts.body } : {}) });
      if (draftsDown) return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('') });
      if (method === 'PUT') serverDrafts.set(id, opts!.body!);
      if (method === 'DELETE') serverDrafts.delete(id);
      const has = serverDrafts.has(id);
      const status = method === 'GET' ? (has ? 200 : 404) : 204;
      return Promise.resolve({ ok: status < 300, status, text: () => Promise.resolve(has ? serverDrafts.get(id)! : '') });
    }
    if (opts?.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body || '{}') as Record<string, unknown> });
      const ok = postReply.status >= 200 && postReply.status < 300;
      const reply = {
        ok, status: postReply.status,
        json: () => Promise.resolve(ok ? {} : { error: postReply.error || 'boom' }),
      };
      if (parkPosts) return new Promise(resolve => { parkedPosts.push(resolve); });
      return Promise.resolve(reply);
    }
    return new Promise(resolve => { parked.push({ resolve }); });
  }) as unknown as typeof fetch;

  new Function(scriptBody)();
}

/** Resolve the outstanding poll with `view`, then let the page render. */
async function deliver(view: Record<string, unknown>): Promise<void> {
  const next = parked.shift();
  if (!next) throw new Error('no poll outstanding');
  next.resolve({ ok: true, status: 200, json: () => Promise.resolve(view) });
  await flush();
}

let version = 0;
const view = (waiting: unknown[], busy: unknown[] = []): Record<string, unknown> =>
  ({ version: ++version, busy, busyCount: busy.length, waiting });

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  sessionId: 's-1', name: 'alpha', cwd: '/repo', idleAt: new Date().toISOString(),
  options: ['Do the first thing', 'Do the second thing'], ...over,
});

const cards = (): HTMLElement[] => [...document.querySelectorAll('.card')] as HTMLElement[];
const well = (i = 0): HTMLTextAreaElement | null => cards()[i]?.querySelector('.well') ?? null;
const sendBtn = (i = 0): HTMLButtonElement | null => cards()[i]?.querySelector('.send') ?? null;
const dismissBtn = (i = 0): HTMLButtonElement | null => cards()[i]?.querySelector('.dismiss') ?? null;

async function type(text: string, i = 0): Promise<void> {
  const w = well(i)!;
  w.value = text;
  w.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
}

beforeEach(() => { boot(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('pager page harness', () => {
  it('renders a card with its option buttons', async () => {
    await deliver(view([entry()]));

    expect(cards()).toHaveLength(1);
    const opts = [...cards()[0].querySelectorAll('.option')].map(b => b.textContent);
    expect(opts).toEqual(['Do the first thing', 'Do the second thing']);
  });

  it('leaves exactly one poll outstanding after each render', async () => {
    await deliver(view([entry()]));
    expect(parked).toHaveLength(1);
  });
});

describe('the free-text well', () => {
  it('offers a well with the something-else placeholder on a card with options', async () => {
    await deliver(view([entry()]));

    expect(well()).not.toBeNull();
    expect(well()!.placeholder).toContain('something else');
  });

  it('sits between the options and the action row', async () => {
    // Send lives in the foot, so the well must be directly above it for the two
    // to read as one control.
    await deliver(view([entry()]));
    const kids = [...cards()[0].children].map(n => n.className);

    expect(kids.indexOf('options')).toBeLessThan(kids.indexOf('well-wrap'));
    expect(kids.indexOf('well-wrap')).toBeLessThan(kids.indexOf('card-foot'));
  });

  it('hides Send until there is something to send', async () => {
    await deliver(view([entry()]));
    expect(sendBtn()!.hidden).toBe(true);

    await type('   ');
    expect(sendBtn()!.hidden).toBe(true);

    await type('do something else');
    expect(sendBtn()!.hidden).toBe(false);

    await type('');
    expect(sendBtn()!.hidden).toBe(true);
  });

  it('sends the trimmed text to that card own session and takes the card away', async () => {
    await deliver(view([entry({ sessionId: 'sess-abc' })]));
    await type('  do something else  ');

    sendBtn()!.click();
    await flush();

    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('/api/sessions/sess-abc/messages');
    expect(posts[0].body).toEqual({ prompt: 'do something else', origin: 'user' });
    expect(cards()).toHaveLength(0);
  });

  it('locks the well and every button while a send is in flight', async () => {
    await deliver(view([entry()]));
    await type('hello');
    const w = well()!, s = sendBtn()!, d = dismissBtn()!;
    const opt = cards()[0].querySelector('.option') as HTMLButtonElement;

    // Hold the POST open so the in-flight state is observable.
    let release: () => void = () => {};
    globalThis.fetch = (() => new Promise(res => {
      release = () => res({ ok: true, status: 200, json: () => Promise.resolve({}) });
    })) as unknown as typeof fetch;

    s.click();
    await flush();

    expect([w.disabled, s.disabled, d.disabled, opt.disabled]).toEqual([true, true, true, true]);
    release();
  });
});

describe('drafts survive anything the user did not do', () => {
  it('keeps the text when the board rebuilds', async () => {
    await deliver(view([entry()]));
    await type('half a sentence');

    // Any other session going busy re-renders the whole board.
    await deliver(view([entry()], [{ sessionId: 's-9', name: 'other' }]));

    expect(well()!.value).toBe('half a sentence');
    expect(sendBtn()!.hidden).toBe(false);
  });

  it('re-grows a restored draft so a multi-line message is not clipped', async () => {
    // jsdom has no layout, so this pins that the auto-grow ran on restore (it
    // sets height to 'auto' before measuring) rather than the resulting pixels.
    // The visual result is covered by manual signoff, but the regression this
    // catches — a restored draft left in a one-row, overflow:hidden box — is the
    // one that makes surviving text look lost.
    await deliver(view([entry()]));
    await type('line one\nline two\nline three');

    await deliver(view([entry()], [{ sessionId: 's-9', name: 'other' }]));

    expect(well()!.value).toBe('line one\nline two\nline three');
    expect(well()!.style.height).toBe('auto');
  });

  it('keeps the text when the session briefly leaves the board and returns', async () => {
    // The busy blip is why drafts are not pruned like `acted`: another client
    // sending would otherwise delete text this user is still writing.
    await deliver(view([entry()]));
    await type('half a sentence');

    await deliver(view([], [{ sessionId: 's-1', name: 'alpha' }]));
    expect(cards()).toHaveLength(0);

    await deliver(view([entry()]));
    expect(well()!.value).toBe('half a sentence');
  });

  it('drops the draft once the message is actually sent', async () => {
    await deliver(view([entry()]));
    await type('sent text');
    sendBtn()!.click();
    await flush();

    // The send makes the session busy, so it leaves the board and the local
    // suppression lifts; it returns later holding a fresh offer.
    await deliver(view([], [{ sessionId: 's-1', name: 'alpha' }]));
    await deliver(view([entry()]));

    expect(well()!.value).toBe('');
    expect(sendBtn()!.hidden).toBe(true);
  });

  it('keeps the draft when the card is dismissed, since chat shares it', async () => {
    await deliver(view([entry()]));
    await type('kept text');
    dismissBtn()!.click();
    await flush();

    await deliver(view([]));
    await deliver(view([entry()]));

    expect(well()!.value).toBe('kept text');
  });
});

describe('the well shares the chat draft (/api/sessions/:id/draft)', () => {
  const settle = (): Promise<void> => new Promise(r => setTimeout(r, 1100));

  it('loads the saved draft into the well when the card first appears', async () => {
    serverDrafts.set('s-1', 'typed in chat');
    await deliver(view([entry()]));
    await flush();
    expect(well()!.value).toBe('typed in chat');
    expect(sendBtn()!.hidden).toBe(false);
  });

  it('saves typing after a pause, and a whitespace-only well deletes it', async () => {
    await deliver(view([entry()]));
    await type('for chat too');
    expect(serverDrafts.has('s-1')).toBe(false);
    await settle();
    expect(serverDrafts.get('s-1')).toBe('for chat too');

    await type('   ');
    await settle();
    expect(serverDrafts.has('s-1')).toBe(false);
  });

  it('deletes the draft once the message is sent', async () => {
    serverDrafts.set('s-1', 'send me');
    await deliver(view([entry()]));
    await flush();
    sendBtn()!.click();
    await flush();
    expect(posts).toHaveLength(1);
    expect(serverDrafts.has('s-1')).toBe(false);
  });

  it('adopts a newer draft from chat on focus, but never over unsaved typing', async () => {
    serverDrafts.set('s-1', 'v1');
    await deliver(view([entry()]));
    await flush();
    expect(well()!.value).toBe('v1');

    serverDrafts.set('s-1', 'v2 from chat');
    well()!.dispatchEvent(new Event('focus'));
    await flush();
    expect(well()!.value).toBe('v2 from chat');

    await type('mine, not saved yet');
    serverDrafts.set('s-1', 'v3 from chat');
    well()!.dispatchEvent(new Event('focus'));
    await flush();
    expect(well()!.value).toBe('mine, not saved yet');
  });

  it('keeps the local text when the draft store is unreachable', async () => {
    await deliver(view([entry()]));
    await type('local only');
    draftsDown = true;
    await settle();
    well()!.dispatchEvent(new Event('focus'));
    await flush();
    expect(well()!.value).toBe('local only');
  });
});

describe('clicking an option stages it into the card', () => {
  const optionButtons = (i = 0): HTMLButtonElement[] =>
    [...cards()[i].querySelectorAll('.option')] as HTMLButtonElement[];

  it('fills that card own well and sends nothing', async () => {
    await deliver(view([entry()]));

    optionButtons()[0].click();
    await flush();

    expect(posts).toHaveLength(0);
    expect(well()!.value).toBe('Do the first thing');
    expect(sendBtn()!.hidden).toBe(false);
    expect(cards()).toHaveLength(1);
  });

  it('focuses the well, which is what engages the board hold', async () => {
    // The hold is a predicate over document.activeElement. A click on a BUTTON
    // does not focus a textarea, so without an explicit focus the board could
    // rebuild under the user mid-decision — the interruption the hold exists to
    // prevent.
    await deliver(view([entry()]));

    optionButtons()[0].click();
    await flush();

    expect(document.activeElement).toBe(well());
  });

  it('keeps the staged text through a board rebuild', async () => {
    await deliver(view([entry()]));
    optionButtons()[0].click();
    await flush();
    well()!.blur();
    await flush();

    await deliver(view([entry()], [{ sessionId: 's-9', name: 'other' }]));

    expect(well()!.value).toBe('Do the first thing');
  });

  it('leaves every option live so the user can change their mind', async () => {
    // No muting here, unlike the main UI: a pager card has no shared well, so
    // switching between offered options is the normal act.
    await deliver(view([entry()]));

    optionButtons()[0].click();
    await flush();
    for (const b of optionButtons()) expect(b.disabled).toBe(false);

    optionButtons()[1].click();
    await flush();

    expect(well()!.value).toBe('Do the second thing');
    expect(posts).toHaveLength(0);
  });

  it('still sends when Send is pressed after staging', async () => {
    await deliver(view([entry({ sessionId: 'sess-abc' })]));
    optionButtons()[0].click();
    await flush();

    sendBtn()!.click();
    await flush();

    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ prompt: 'Do the first thing', origin: 'user' });
    expect(cards()).toHaveLength(0);
  });
});

describe('the board holds still while the user is typing', () => {
  const other = { sessionId: 's-9', name: 'other' };

  async function focusWell(): Promise<HTMLTextAreaElement> {
    const w = well()!;
    w.focus();
    await flush();
    expect(document.activeElement).toBe(w);
    return w;
  }

  it('keeps running rows live while the board is held', async () => {
    // The page must not look frozen: only the board is deferred.
    await deliver(view([entry()]));
    await focusWell();

    await deliver(view([entry({ name: 'renamed' })], [other]));

    expect([...document.querySelectorAll('.run-name')].map(n => n.textContent)).toEqual(['other']);
    expect(cards()[0].querySelector('.name')!.textContent).toBe('alpha');
  });

  it('does not rebuild the board or move focus while a well is focused', async () => {
    await deliver(view([entry()]));
    const w = await focusWell();
    await type('mid sentence');

    await deliver(view([entry()], [other]));

    expect(well()).toBe(w);
    expect(document.activeElement).toBe(w);
    expect(w.value).toBe('mid sentence');
  });

  it('applies the stashed view once focus leaves', async () => {
    await deliver(view([entry()]));
    const w = await focusWell();
    await deliver(view([entry({ name: 'renamed' })]));
    expect(cards()[0].querySelector('.name')!.textContent).toBe('alpha');

    w.blur();
    await flush();

    expect(cards()[0].querySelector('.name')!.textContent).toBe('renamed');
  });

  it('keeps only the newest stashed view, not a queue', async () => {
    await deliver(view([entry()]));
    const w = await focusWell();

    await deliver(view([entry({ name: 'first' })]));
    await deliver(view([entry({ name: 'second' })]));
    await deliver(view([entry({ name: 'third' })]));
    w.blur();
    await flush();

    expect(cards()[0].querySelector('.name')!.textContent).toBe('third');
  });

  it('stays held when focus moves between two wells', async () => {
    await deliver(view([entry({ sessionId: 's-1' }), entry({ sessionId: 's-2', name: 'beta' })]));
    well(0)!.focus();
    await flush();
    // Stash something first: without a pending view, releasing the hold is a
    // no-op and a missing re-check would go unnoticed.
    await deliver(view([entry({ sessionId: 's-1', name: 'renamed' }), entry({ sessionId: 's-2', name: 'beta' })]));
    expect(cards()[0].querySelector('.name')!.textContent).toBe('alpha');

    const second = well(1)!;
    second.focus();
    await flush();

    // focusout fires before the next element takes focus, so releasing without
    // re-checking would rebuild the board out from under the user mid-move.
    expect(cards()[0].querySelector('.name')!.textContent).toBe('alpha');
    expect(document.activeElement).toBe(second);
  });

  it('only a well on the board holds the board', async () => {
    // Scoping the predicate to the board keeps an unrelated textarea elsewhere on
    // the page from freezing triage if one is ever added.
    await deliver(view([entry()]));
    const stray = document.createElement('textarea');
    stray.className = 'well';
    document.body.appendChild(stray);
    stray.focus();
    await flush();

    await deliver(view([entry({ name: 'renamed' })]));

    expect(cards()[0].querySelector('.name')!.textContent).toBe('renamed');
    stray.remove();
  });

  it('does not prune the acted suppression from a board render it skipped', async () => {
    // The prune belongs with the draw, not with every response. If it ran on a
    // view whose cards were never rendered, a card the user just dismissed would
    // lose its suppression and reappear.
    await deliver(view([entry({ sessionId: 's-1' }), entry({ sessionId: 's-2', name: 'beta' })]));
    dismissBtn(0)!.click();
    await flush();
    expect(cards()).toHaveLength(1);

    well(0)!.focus();
    await flush();
    // Skipped while held — this is the view that would prune s-1's suppression.
    await deliver(view([entry({ sessionId: 's-2', name: 'beta' })]));
    // s-1 is back in the newest view, which is the one that will actually apply.
    await deliver(view([entry({ sessionId: 's-1' }), entry({ sessionId: 's-2', name: 'beta' })]));
    well(0)!.blur();
    await flush();

    expect(cards()).toHaveLength(1);
    expect(cards()[0].querySelector('.name')!.textContent).toBe('beta');
  });

  it('cannot wedge when the focused well is removed by something else', async () => {
    // The hold is a predicate over live DOM, not a flag, so a focused node that
    // disappears must not strand the board.
    await deliver(view([entry()]));
    const w = await focusWell();
    w.remove();

    await deliver(view([entry({ name: 'renamed' })]));

    expect(cards()[0].querySelector('.name')!.textContent).toBe('renamed');
  });

  it('releases the hold when the page is hidden', async () => {
    await deliver(view([entry()]));
    await focusWell();
    await deliver(view([entry({ name: 'renamed' })]));

    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();

    expect(cards()[0].querySelector('.name')!.textContent).toBe('renamed');
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  it('releases the hold after the maximum duration with no event at all', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      boot();
      await deliver(view([entry()]));
      await focusWell();
      await deliver(view([entry({ name: 'renamed' })]));
      expect(cards()[0].querySelector('.name')!.textContent).toBe('alpha');

      await vi.advanceTimersByTimeAsync(60_000);
      await flush();

      expect(cards()[0].querySelector('.name')!.textContent).toBe('renamed');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a failed send does not cost the user their typing', () => {
  it('keeps the draft and re-enables the controls on an unexpected failure', async () => {
    await deliver(view([entry()]));
    await type('precious text');
    postReply = { status: 500, error: 'server exploded' };

    sendBtn()!.click();
    await flush();

    expect(cards()).toHaveLength(1);
    expect(well()!.value).toBe('precious text');
    expect(well()!.disabled).toBe(false);
    expect(sendBtn()!.disabled).toBe(false);
    expect(cards()[0].querySelector('.card-msg')!.textContent).toContain('server exploded');

    // The live textarea keeps its value whether or not the draft was stored, so
    // only a rebuild proves the text would actually survive.
    await deliver(view([entry()]));
    expect(well()!.value).toBe('precious text');
  });

  it('cannot be sent twice when a background view rebuilds the board mid-flight', async () => {
    // Tapping Send blurs the well, which releases the hold and rebuilds the
    // board — while the POST is still in flight. A rebuilt card is a fresh node
    // that never saw lock(true), so without suppressing the card at the moment
    // the action starts, the second tap delivers a duplicate message.
    await deliver(view([entry()]));
    well()!.focus();
    await flush();
    await type('once only');
    await deliver(view([entry()], [{ sessionId: 's-9', name: 'other' }]));

    parkPosts = true;
    well()!.blur();
    sendBtn()!.click();
    await flush();

    expect(posts).toHaveLength(1);
    const stillThere = sendBtn();
    if (stillThere && !stillThere.hidden) {
      stillThere.click();
      await flush();
    }
    expect(posts).toHaveLength(1);

    parkedPosts.forEach(r => r({ ok: true, status: 200, json: () => Promise.resolve({}) }));
    await flush();
  });

  it('takes the card away when the session is already busy or gone', async () => {
    await deliver(view([entry()]));
    await type('too late');
    postReply = { status: 409 };

    sendBtn()!.click();
    await flush();

    expect(cards()).toHaveLength(0);
  });

  it('keeps the text after a 409, because the message was never delivered', async () => {
    // A 409 is the session being busy, not the user resolving the card. Treating
    // it like a successful send would destroy typing over something the user did
    // not do.
    await deliver(view([entry()]));
    await type('never delivered');
    postReply = { status: 409 };
    sendBtn()!.click();
    await flush();

    await deliver(view([], [{ sessionId: 's-1', name: 'alpha' }]));
    await deliver(view([entry()]));

    expect(well()!.value).toBe('never delivered');
  });
});

describe('wake badge', () => {
  it('shows the cadence on a card and a running row, paused and failed variants', async () => {
    await deliver(view(
      [entry({ wake: { everyHours: 1 } }), entry({ sessionId: 's-2', wake: { everyHours: 2, failed: true } }), entry({ sessionId: 's-3' })],
      [{ sessionId: 'b-1', name: 'busy one', wake: { everyHours: 4, pausedReason: 'expired' } }],
    ));
    const badges = cards().map(c => c.querySelector('.wake'));
    expect(badges[0]!.textContent).toBe('wake 1h');
    expect(badges[1]!.className).toBe('wake failed');
    expect(badges[2]).toBeNull();
    const rowBadge = document.querySelector('.run-row .wake')!;
    expect(rowBadge.textContent).toBe('wake paused');
    expect(rowBadge.className).toBe('wake paused');
  });
});

describe('scheduled wakes list', () => {
  it('renders read-only cards with linked titles, state and note', async () => {
    const soon = new Date(Date.now() + 2 * 3600_000).toISOString();
    await deliver({
      ...view([entry()], [{ sessionId: 'b-1', name: 'busy one' }]),
      wakes: [
        { sessionId: 'k-1', name: 'track one', everyHours: 2, nextWakeAt: soon, note: 'waiting on PR 5', waiting: true },
        { sessionId: 'k-2', name: 'track two', everyHours: 1, nextWakeAt: soon, pausedReason: 'failures', lastResult: 'error', lastWakeAt: new Date().toISOString() },
      ],
    });
    const wakeCards = [...document.querySelectorAll('.wake-card')] as HTMLElement[];
    expect(document.querySelector('.section-title')!.textContent).toBe('Scheduled wakes (2)');
    expect(wakeCards).toHaveLength(2);
    expect(wakeCards[0].querySelector('.name.link')!.textContent).toBe('track one');
    expect(wakeCards[0].querySelector('.tag')!.textContent).toBe('waiting on you');
    expect(wakeCards[0].querySelector('.wake-line')!.textContent).toMatch(/^Next wake in 2h/);
    expect(wakeCards[0].querySelector('.wake-note')!.textContent).toBe('waiting on PR 5');
    expect(wakeCards[0].querySelector('button, textarea')).toBeNull();
    expect(wakeCards[1].className).toBe('wake-card paused');
    expect(wakeCards[1].querySelector('.wake')!.className).toBe('wake paused failed');
    expect(wakeCards[1].querySelector('.wake-line.error')!.textContent).toMatch(/: error$/);
    // Running rows and action cards link to their session too.
    expect(document.querySelector('.run-name')!.classList.contains('link')).toBe(true);
    expect(cards()[0].querySelector('.name')!.classList.contains('link')).toBe(true);
  });

  it('shows nothing when no session has a wake', async () => {
    await deliver(view([entry()]));
    expect(document.getElementById('wakes')!.textContent).toBe('');
  });

  it('shows how far off a first wake is when it is beyond one cadence', async () => {
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const hour = new Date(Date.now() + 3_600_000).toISOString();
    await deliver(view([
      entry({ wake: { everyHours: 24, nextWakeAt: week } }),
      entry({ sessionId: 's-2', wake: { everyHours: 24, nextWakeAt: hour } }),
    ]));
    const badges = cards().map(c => c.querySelector('.wake')!.textContent);
    expect(badges).toEqual(['wake in 7d', 'wake 1d']);
  });

  it('says "would wake" for a session in auto-archive', async () => {
    const soon = new Date(Date.now() + 3600_000).toISOString();
    await deliver({
      ...view([entry({ wake: { everyHours: 3, archived: true } })]),
      wakes: [{ sessionId: 'k-1', name: 'parked', everyHours: 3, nextWakeAt: soon, archived: true }],
    });
    expect(cards()[0].querySelector('.wake')!.textContent).toBe('would wake 3h');
    const card = document.querySelector('.wake-card')!;
    expect(card.querySelector('.wake')!.className).toBe('wake archived');
    expect(card.querySelector('.wake-line')!.textContent).toMatch(/^In auto-archive\. Would wake in 1h .* if moved out\.$/);
  });
});

describe('find box (session-list parity)', () => {
  const names = (sel: string): string[] => [...document.querySelectorAll(sel)].map(n => n.textContent ?? '');
  const find = async (q: string): Promise<void> => {
    const f = document.getElementById('find') as HTMLInputElement;
    f.value = q;
    f.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
  };
  const soon = new Date(Date.now() + 3600000).toISOString();
  const board = () => ({
    ...view(
      [entry({ sessionId: 's-1', name: 'fix routing bug' }), entry({ sessionId: 's-2', name: 'triage email' })],
      [{ sessionId: 'b-1', name: 'routing build' }, { sessionId: 'b-2', name: 'other work' }],
    ),
    wakes: [{ sessionId: 'k-1', name: 'pr review track', everyHours: 2, nextWakeAt: soon }],
  });

  it('the shared matcher is loaded by the page', () => {
    expect((window as unknown as { cacoPagerFilter?: unknown }).cacoPagerFilter).toBeDefined();
  });

  it('fuzzy-filters cards, running rows and wakes without a round trip', async () => {
    await deliver(board());
    await find('rtg');
    expect(names('.card .name')).toEqual(['fix routing bug']);
    expect(names('.run-name')).toEqual(['routing build']);
    expect(names('.wake-card .name')).toEqual([]);
    expect(parked).toHaveLength(1);

    await find('');
    expect(names('.card .name')).toEqual(['fix routing bug', 'triage email']);
    expect(names('.wake-card .name')).toEqual(['pr review track']);
  });

  it('says nothing matches rather than nothing waiting', async () => {
    await deliver(board());
    await find('zzz');
    expect(document.querySelector('.empty')?.textContent).toBe('No waiting session matches.');
  });

  it('keeps the card holding the caret even when the query excludes it', async () => {
    await deliver(board());
    well(0)!.focus();
    await type('draft', 0);
    (document.getElementById('find') as HTMLInputElement).value = 'triage';
    await deliver(board());
    // Typing keeps the board held, so the kept card is still there with its text.
    expect(well(0)!.value).toBe('draft');
  });

  it('applies the filter to later polls too', async () => {
    await deliver(board());
    await find('triage');
    await deliver(board());
    expect(names('.card .name')).toEqual(['triage email']);
  });

  it('clears the filter when a session link is opened', async () => {
    await deliver(board());
    await find('triage');
    const link = document.querySelector('.card .name.link') as HTMLElement | null;
    expect(link).not.toBeNull();
    try { link!.click(); } catch { /* jsdom navigation not implemented */ }
    expect((document.getElementById('find') as HTMLInputElement).value).toBe('');
  });
});

describe('pin glyph', () => {
  it('renders the glyph on waiting cards, wake cards and running rows', async () => {
    const soon = new Date(Date.now() + 3600000).toISOString();
    await deliver({
      ...view([entry({ glyph: '🔥' }), entry({ sessionId: 's-2', name: 'plain' })], [{ sessionId: 'b-1', name: 'busy', glyph: '🔥' }]),
      wakes: [{ sessionId: 'k-1', name: 'w', everyHours: 2, nextWakeAt: soon, glyph: '⭐' }],
    });
    expect(cards()[0].querySelector('.card-head .card-pin')?.textContent).toBe('🔥');
    expect(cards()[1].querySelector('.card-pin')).toBeNull();
    expect(document.querySelector('.wake-card .card-pin')?.textContent).toBe('⭐');
    const row = document.querySelector('.run-row')!;
    expect(row.lastElementChild?.className).toBe('card-pin');
    expect(row.lastElementChild?.textContent).toBe('🔥');
  });
});

describe('pager-filter matchesQuery', () => {
  it('matches the session list rule', () => {
    expect(matchesQuery('Fix Routing Bug', 'frb')).toBe(true);
    expect(matchesQuery('Fix Routing Bug', 'bfr')).toBe(false);
    expect(matchesQuery('anything', '   ')).toBe(true);
  });
});

describe('offer todos on the card (spec-offer-todos)', () => {
  const TODO = 'todo: Approve PR 5938 at https://example.com/pr/5938';
  const todos = (i = 0): HTMLElement[] => [...cards()[i].querySelectorAll('.todo')] as HTMLElement[];
  const optionTexts = (i = 0): string[] => [...cards()[i].querySelectorAll('.option')].map(b => b.textContent ?? '');

  it('A5: renders todos above the option buttons, with the emoji and the full text', async () => {
    await deliver(view([entry({ options: ['Continue', TODO, 'Retry'] })]));
    const kids = [...cards()[0].querySelector('.options')!.children];
    expect(kids.map(k => k.className)).toEqual(['todo', 'option', 'option']);
    const [row] = todos();
    expect(row.querySelector('.todo-emoji')!.textContent).toBe('📋');
    expect(row.textContent).toBe('📋' + TODO);
    const a = row.querySelector('a')!;
    expect(a.getAttribute('href')).toBe('https://example.com/pr/5938');
    expect(a.target).toBe('_blank');
    expect(a.rel).toBe('noopener noreferrer');
    expect(optionTexts()).toEqual(['Continue', 'Retry']);
  });

  it('A5: clicking a todo stages and sends nothing', async () => {
    await deliver(view([entry({ options: ['Continue', TODO] })]));
    todos()[0].click();
    await flush();
    expect(well()!.value).toBe('');
    expect(posts).toHaveLength(0);
  });

  it('A5: a todo-only card still has the well, and Send follows its usual rule', async () => {
    await deliver(view([entry({ options: [TODO] })]));
    expect(optionTexts()).toEqual([]);
    expect(well()).not.toBeNull();
    expect(sendBtn()!.hidden).toBe(true);
    await type('done, continue');
    expect(sendBtn()!.hidden).toBe(false);
    sendBtn()!.click();
    await flush();
    expect(posts).toHaveLength(1);
  });

  it('A5: markup in a todo renders as text', async () => {
    await deliver(view([entry({ options: ['todo: <img src=x onerror="alert(1)">'] })]));
    expect(cards()[0].querySelector('img')).toBeNull();
    expect(todos()[0].textContent).toContain('<img');
  });

  it('A6: the notification preview prefers a button over a todo', async () => {
    const ingest = vi.fn();
    const w = window as unknown as { cacoAttention?: unknown };
    w.cacoAttention = { createAttentionOwner: () => ({ ingest }), mountEnableControl: () => {} };
    try {
      boot();
      await deliver(view([entry({ options: [TODO, 'Continue'] }), entry({ sessionId: 's-2', options: [TODO] })]));
      const offerText = ingest.mock.calls[0][3] as (sid: string) => string | undefined;
      expect(offerText('s-1')).toBe('Continue');
      expect(offerText('s-2')).toBe(TODO);
    } finally {
      delete w.cacoAttention;
    }
  });

  it('A10: fails closed to plain text rows when the helper global is missing', async () => {
    const w = window as unknown as { cacoPagerFilter?: unknown };
    const saved = w.cacoPagerFilter;
    delete w.cacoPagerFilter;
    try {
      boot();
      await deliver(view([entry({ options: ['Continue', TODO] })]));
      expect(todos()).toHaveLength(1);
      expect(todos()[0].textContent).toBe('📋' + TODO);
      expect(todos()[0].querySelector('a')).toBeNull();
      expect(optionTexts()).toEqual(['Continue']);
    } finally {
      w.cacoPagerFilter = saved;
    }
  });

  it('A10: a stale card removes its todo links but keeps the text and the draft', async () => {
    await deliver(view([entry({ options: ['Continue', TODO] })]));
    vi.useFakeTimers();
    try {
      const w = well()!;
      w.value = 'my draft';
      w.dispatchEvent(new Event('input', { bubbles: true }));
      w.focus();
      parked.shift()!.resolve({ ok: true, status: 200, json: () => Promise.resolve(view([])) });
      for (let i = 0; i < 8; i++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(61_000);
      const card = cards()[0];
      expect(card.classList.contains('stale')).toBe(true);
      expect(card.querySelector('.todo a')).toBeNull();
      expect(todos()[0].textContent).toBe('📋' + TODO);
      expect(w.value).toBe('my draft');
    } finally {
      vi.useRealTimers();
    }
  });
});

// spec-runaway-safety A6: a safety stop is its own card text, with a well to answer it.
describe('safety notice card', () => {
  it('shows the notice text (as text) on a card without options and sends a human turn', async () => {
    const message = 'Automatic turns paused: <b>not html</b>';
    await deliver(view([entry({ options: [], safetyNotice: { layer: 3, message, at: new Date().toISOString() } })]));
    const note = cards()[0].querySelector('.safety-notice')!;
    expect(note.textContent!.startsWith(message + ' (Stopped ')).toBe(true);
    expect(note.querySelector('b')).toBeNull();
    expect(cards()[0].querySelectorAll('.option')).toHaveLength(0);
    await type('carry on');
    sendBtn()!.click();
    await flush();
    expect(posts[0].body).toEqual({ prompt: 'carry on', origin: 'user' });
  });
});

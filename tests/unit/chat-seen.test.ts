// @vitest-environment jsdom
/**
 * Observation gating (spec-portal-notifications A6, dot part): an idle marks the
 * session observed only when the chat is seen, and a hidden tab or an inactive
 * portal frame leaves the dot until it is.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const markSessionObserved = vi.hoisted(() => vi.fn(async () => {}));
const active = vi.hoisted(() => ({ id: 's1' as string | null }));
vi.mock('../../public/ts/session-observed.js', () => ({ markSessionObserved }));
vi.mock('../../public/ts/app-state.js', () => ({ getActiveSessionId: () => active.id, onActiveSessionChange: () => () => {} }));

import { observeWhenSeen, setFrameActive, isChatSeen, isChatOnScreen, shownSessionId, onShownSessionChange, _resetChatSeenForTest } from '../../public/ts/chat-seen.js';

let visibility = 'visible';
let focused = true;

beforeEach(() => {
  _resetChatSeenForTest();
  markSessionObserved.mockClear();
  active.id = 's1';
  visibility = 'visible';
  focused = true;
  document.body.innerHTML = '';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility as DocumentVisibilityState);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('observeWhenSeen', () => {
  it('marks at once when the top window is visible and focused', () => {
    observeWhenSeen('s1');
    expect(markSessionObserved).toHaveBeenCalledWith('s1');
  });

  it('a hidden tab keeps the dot until the tab is seen again', () => {
    visibility = 'hidden';
    focused = false;
    observeWhenSeen('s1');
    expect(markSessionObserved).not.toHaveBeenCalled();
    visibility = 'visible';
    focused = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(markSessionObserved).toHaveBeenCalledWith('s1');
  });

  it('a visible but unfocused window does not count as seen', () => {
    focused = false;
    expect(isChatSeen()).toBe(false);
    observeWhenSeen('s1');
    expect(markSessionObserved).not.toHaveBeenCalled();
    focused = true;
    window.dispatchEvent(new Event('focus'));
    expect(markSessionObserved).toHaveBeenCalledTimes(1);
  });

  it('does not observe a deferred session the user has since left', () => {
    visibility = 'hidden';
    observeWhenSeen('s1');
    active.id = 's2';
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(markSessionObserved).not.toHaveBeenCalled();
  });
});

describe('inside the portal', () => {
  let topSpy: ReturnType<typeof vi.spyOn> | null = null;
  beforeEach(() => {
    topSpy = vi.spyOn(window, 'top', 'get').mockReturnValue({} as Window);
  });
  afterEach(() => { topSpy?.mockRestore(); });

  it('an inactive frame keeps the dot until the portal makes it active', () => {
    setFrameActive(false);
    observeWhenSeen('s1');
    expect(markSessionObserved).not.toHaveBeenCalled();
    setFrameActive(true);
    expect(markSessionObserved).toHaveBeenCalledWith('s1');
  });

  it('the active, focused frame observes at once', () => {
    setFrameActive(true);
    observeWhenSeen('s1');
    expect(markSessionObserved).toHaveBeenCalledWith('s1');
  });

  it('the active frame counts as seen without its own focus (the portal folds focus in)', () => {
    focused = false;
    setFrameActive(true);
    expect(isChatOnScreen('s1')).toBe(true);
    setFrameActive(false);
    expect(isChatOnScreen('s1')).toBe(false);
  });
});

/** The index.html layout around the chat, as the picker and applet hide it. */
function layout(): { panel: HTMLElement; chat: HTMLElement; picker: HTMLElement; applet: HTMLElement } {
  document.body.innerHTML =
    '<div class="work-area"><div id="sessionView" class="session-panel hidden"></div>' +
    '<div id="chatPanel" class="chat-panel"><div id="chat"></div></div>' +
    '<div id="appletPanel" class="applet-panel hidden"></div></div>';
  const $ = (id: string) => document.getElementById(id)!;
  return { panel: $('chatPanel'), chat: $('chat'), picker: $('sessionView'), applet: $('appletPanel') };
}

describe('the chat must be rendered, not just active', () => {
  it('a picker covering the chat (narrow layout) keeps the dot and lets the alert through, then flushes when shown', async () => {
    const { panel, picker } = layout();
    picker.classList.remove('hidden');
    // style.css hides .chat-panel while the picker is open on a narrow screen.
    panel.style.display = 'none';
    expect(isChatOnScreen('s1')).toBe(false);
    expect(shownSessionId()).toBeNull();
    observeWhenSeen('s1');
    expect(markSessionObserved).not.toHaveBeenCalled();
    picker.classList.add('hidden');
    panel.style.display = '';
    await Promise.resolve();
    expect(markSessionObserved).toHaveBeenCalledWith('s1');
  });

  it('an expanded applet or the new-chat view hides the chat', () => {
    const { chat, applet } = layout();
    expect(isChatOnScreen('s1')).toBe(true);
    applet.classList.remove('hidden');
    applet.classList.add('expanded');
    expect(isChatOnScreen('s1')).toBe(false);
    applet.classList.add('hidden');
    chat.classList.add('hidden');
    expect(isChatOnScreen('s1')).toBe(false);
  });

  it('another session is never on screen', () => {
    layout();
    expect(isChatOnScreen('s2')).toBe(false);
  });

  it('reports the shown session as the layout changes', async () => {
    const { panel } = layout();
    const seen: Array<string | null> = [];
    onShownSessionChange(id => seen.push(id));
    panel.style.display = 'none';
    await Promise.resolve();
    panel.style.display = '';
    await Promise.resolve();
    expect(seen).toEqual([null, 's1']);
  });
});

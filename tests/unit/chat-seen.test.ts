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
vi.mock('../../public/ts/app-state.js', () => ({ getActiveSessionId: () => active.id }));

import { observeWhenSeen, setFrameActive, isChatSeen, _resetChatSeenForTest } from '../../public/ts/chat-seen.js';

let visibility = 'visible';
let focused = true;

beforeEach(() => {
  _resetChatSeenForTest();
  markSessionObserved.mockClear();
  active.id = 's1';
  visibility = 'visible';
  focused = true;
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
});

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/instance-identity.js', () => ({ getInstanceIdentity: () => ({ id: 'id-1', name: 'laptop' }) }));

import { parsePagerQuery, pagerFeed } from '../../src/routes/pager.js';
import { idleFeed } from '../../src/idle-feed.js';

describe('pagerFeed (spec-portal-notifications)', () => {
  it('carries the instance identity, epoch, head and the last 20 idle events', () => {
    idleFeed._resetForTest();
    for (let i = 0; i < 22; i++) idleFeed.append('s' + i, 'r', 'interactive');
    const feed = pagerFeed();
    expect(feed.instance).toEqual({ id: 'id-1', name: 'laptop' });
    expect(feed.epoch).toBe(idleFeed.epoch);
    expect(feed.head).toBe(22);
    expect(feed.events.map(e => e.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 3));
    idleFeed._resetForTest();
  });
});

describe('parsePagerQuery', () => {
  it('reads a valid since and wait', () => {
    expect(parsePagerQuery({ since: '42', wait: '5000' })).toEqual({ since: 42, wait: 5000 });
  });

  it('treats an absent since as no cursor (answer immediately)', () => {
    expect(parsePagerQuery({ wait: '1000' }).since).toBeUndefined();
  });

  it('treats a non-numeric since as no cursor rather than 0', () => {
    // Coercing to 0 would make a garbage cursor look like "start of time" and
    // park the caller against version 0.
    expect(parsePagerQuery({ since: 'abc' }).since).toBeUndefined();
    expect(parsePagerQuery({ since: '' }).since).toBeUndefined();
  });

  it('accepts since=0', () => {
    expect(parsePagerQuery({ since: '0' }).since).toBe(0);
  });

  it('defaults wait to 0 when absent, non-numeric, or non-positive', () => {
    expect(parsePagerQuery({}).wait).toBe(0);
    expect(parsePagerQuery({ wait: 'soon' }).wait).toBe(0);
    expect(parsePagerQuery({ wait: '0' }).wait).toBe(0);
    expect(parsePagerQuery({ wait: '-1' }).wait).toBe(0);
  });

  it('passes an over-large wait through for the feed to clamp', () => {
    // The parser does not own the ceiling; ActivityVersion.clampWait does, so the
    // cap lives in one place.
    expect(parsePagerQuery({ wait: '60000' }).wait).toBe(60000);
  });
});

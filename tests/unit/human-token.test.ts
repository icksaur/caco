/**
 * spec-runaway-safety: the human UI token is only served inline to a page
 * navigation, removes its own script element, and is checked in constant time.
 */
import { describe, it, expect } from 'vitest';
import {
  hasHumanToken, pageMayReceiveToken, injectHumanToken, humanTokenBootstrap, _humanTokenForTests,
  HUMAN_TOKEN_GLOBAL,
} from '../../src/human-token.js';

const html = '<html><head><title>x</title></head><body></body></html>';

describe('human UI token', () => {
  it('is a long random value accepted only exactly', () => {
    const t = _humanTokenForTests();
    expect(t.length).toBeGreaterThanOrEqual(40);
    expect(hasHumanToken({ 'x-caco-human': t })).toBe(true);
    expect(hasHumanToken({})).toBe(false);
    expect(hasHumanToken({ 'x-caco-human': t.slice(1) })).toBe(false);
    expect(hasHumanToken({ 'x-caco-human': t + 'x' })).toBe(false);
    expect(hasHumanToken({ 'x-caco-human': 'user' })).toBe(false);
  });

  it('is served to a page navigation (document or frame) only, not to a fetch of the page', () => {
    expect(pageMayReceiveToken({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).toBe(true);
    expect(pageMayReceiveToken({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' })).toBe(true);
    expect(pageMayReceiveToken({ 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' })).toBe(false);
    expect(pageMayReceiveToken({ 'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'empty' })).toBe(false);
    expect(pageMayReceiveToken({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'empty' })).toBe(false);
    expect(injectHumanToken(html, { 'sec-fetch-mode': 'cors' })).toBe(html);
    const page = injectHumanToken(html, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    expect(page).toContain(_humanTokenForTests());
    expect(page.indexOf(_humanTokenForTests())).toBeLessThan(page.indexOf('</head>'));
  });

  it('the bootstrap sets the global once and removes its own script element', () => {
    const s = humanTokenBootstrap();
    expect(s).toContain(`window.${HUMAN_TOKEN_GLOBAL}=`);
    expect(s).toContain('document.currentScript.remove()');
  });
});

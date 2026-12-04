import { describe, it, expect } from 'vitest';
import { buildSystemMessage } from '../../src/prompts.js';
import { createDocsTool } from '../../src/dev-docs-tool.js';

/**
 * Falsifiable checks for the trimmed system message (spec-prompt-trim).
 *
 * These are deliberately literal rather than semantic: a "does it still read
 * well" assertion is unfalsifiable, so the suite pins only properties that a
 * regression would actually violate — schema-owned mechanics creeping back in,
 * a rule being stated twice, a must-keep being cut, or a docs pointer rotting.
 */

/** The body only: the per-session cwd is appended after it. */
async function body(): Promise<string> {
  const msg = await buildSystemMessage();
  return msg.content.split('\n## Session Context')[0];
}

describe('the prompt does not restate tool mechanics', () => {
  it('carries no literals owned by a tool schema', async () => {
    // Each of these appears in the description of a tool the model receives in
    // the SAME request, so repeating it here is paid twice for one fact.
    const schemaOwned = [
      'timeoutMs',      // caco_run_workflow
      'caco.reads',     // caco_run_workflow
      'caco.peek',      // caco_run_workflow
      'emit(',          // caco_run_workflow
      'out_',           // retrieve_output
    ];
    const text = await body();
    for (const literal of schemaOwned) expect(text).not.toContain(literal);
  });

  it('names no tool that does not exist', async () => {
    // `list_applets` was referenced by the prompt while absent from the tool
    // list. `report_intent` was too, but has since been reinstated as a real
    // Caco tool (spec-report-intent-tool) and is now legitimately named.
    const text = await body();
    for (const ghost of ['list_applets']) expect(text).not.toContain(ghost);
  });

  it('drops the sections whose content moved to tool descriptions', async () => {
    const text = await body();
    expect(text).not.toContain('## Remember');
    expect(text).not.toContain('## Reading Code Efficiently');
  });
});

describe('each rule is stated once', () => {
  // Concept-level, not phrase-level: a rephrasing that restates the idea still
  // trips these, which a literal phrase match would not.
  const rules: Array<[string, RegExp]> = [
    ['stop searching once you can name the change', /name the (exact )?change/gi],
    ['do not narrate in its own turn', /narrat/gi],
    ['do not re-read what is already in context', /re-?read/gi],
    ['edit matches unique text, not line numbers', /not line numbers/gi],
  ];

  for (const [label, re] of rules) {
    it(`states "${label}" at most once`, async () => {
      const matches = (await body()).match(re) ?? [];
      expect(matches.length).toBeLessThanOrEqual(1);
    });
  }
});

describe('the Response Actions section (spec-offer-todos A7)', () => {
  async function section(): Promise<string> {
    const text = await body();
    return text.split('## Response Actions')[1].split('\n## ')[0];
  }

  it('forbids JSON, quotes, bullets and objects', async () => {
    const s = await section();
    expect(s).toContain('no JSON, no quotes, no bullets or numbering, no objects');
  });

  it('describes todo: lines as tasks, not buttons', async () => {
    const s = await section();
    expect(s).toContain('A line starting with `todo:` is not a button');
    expect(s).toMatch(/at most 3/);
  });

  const todoParagraph = async (): Promise<string> =>
    (await section()).split(/\n\s*\n/).find(p => p.trim().startsWith('A line starting with `todo:`'))!;

  it('keeps the todo paragraph at or under 120 words (A12)', async () => {
    expect((await todoParagraph()).trim().split(/\s+/).length).toBeLessThanOrEqual(120);
  });

  it('states the hardening rules (A13)', async () => {
    const p = (await todoParagraph()).replace(/\s+/g, ' ');
    for (const phrase of [
      'If a tap could get you to do it, make it a button',
      'only reads and quiet, reversible steps',
      'anything others will see or be notified of is a button',
      'from another session',
      'put the full draft text in your reply',
      'a known pattern and an ID you have seen',
      'One current step per todo',
    ]) expect(p).toContain(phrase);
    const example = /```caco-actions\n([\s\S]*?)\n```/.exec(await section())![1];
    expect(example).toMatch(/^todo: .*https:\/\/\S+\/pullrequest\/\d+$/m);
    expect(example.split('\n')).toContain('Done, set autocomplete');
  });

  it('the response-actions doc carries the full rules (A12)', async () => {
    const fs = await import('fs');
    const doc = fs.readFileSync(new URL('../../docs/spec-response-actions.md', import.meta.url), 'utf8');
    for (const h of ['The tap test', 'Draft text in the reply', '**Links.**', 'One current step per todo']) expect(doc).toContain(h);
  });

  it('shows an example block with two plain lines and one todo: line with a URL', async () => {
    const s = await section();
    const example = /```caco-actions\n([\s\S]*?)\n```/.exec(s);
    expect(example).not.toBeNull();
    const lines = example![1].split('\n');
    const todos = lines.filter(l => /^todo:/i.test(l));
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatch(/https:\/\/\S+/);
    expect(lines.filter(l => !/^todo:/i.test(l))).toHaveLength(2);
  });

  it('uses no em dashes', async () => {
    expect(await section()).not.toContain('\u2014');
  });
});

describe('the things only the prompt can say survive', () => {
  it('keeps the four must-keeps', async () => {
    const text = await body();
    // 1. it renders rich HTML in a browser
    expect(text).toContain('SVG');
    // 2. how to learn about itself
    expect(text).toContain('caco_docs');
    // 3. the response-action contract
    expect(text).toContain('caco-actions');
    // 4. the work-economy rules
    expect(text).toContain('Work Economy');
  });

  it('keeps the runtime-note explanation, which no tool description carries', async () => {
    // caco_enable_tools documents listing and enabling but never mentions this
    // block, so the prompt is its only explanation.
    expect(await body()).toContain('<deferred_tools>');
  });

  it('keeps the destructive-action guard in the prompt itself', async () => {
    // Deliberately NOT relocated: AGENTS.md is not eagerly loaded (probed), and
    // running stop.sh kills the user's live session.
    expect(await body()).toContain('stop.sh');
  });

  it('states no personal rule that copilot-instructions.md already owns', async () => {
    const text = await body();
    expect(text).not.toContain('Co-authored-by');
  });
});

describe('every docs pointer resolves', () => {
  it('names only caco_docs sections that return content', async () => {
    const text = await body();
    const sections = [...text.matchAll(/caco_docs section="([^"]+)"/g)].map(m => m[1]);
    expect(sections.length).toBeGreaterThan(0);

    const [tool] = createDocsTool(process.cwd()) as unknown as Array<{
      handler: (a: { section: string }) => Promise<{ textResultForLlm: string }>;
    }>;
    for (const section of sections) {
      const out = await tool.handler({ section });
      expect(out.textResultForLlm, `caco_docs section="${section}"`).not.toContain('not found');
      expect(out.textResultForLlm.length).toBeGreaterThan(200);
    }
  });
});

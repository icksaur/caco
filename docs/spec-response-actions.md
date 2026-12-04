# Response actions (`caco-actions`)

## Goals

End an assistant message with a fenced `caco-actions` block; Caco renders each line as a clickable button pinned above the input. Tapping a button sends that line verbatim as the next user message. Replaces the old `caco_offer_action` tool — no tool call, no schema, parsed from the message body itself.

## Format

````
```caco-actions
Fix the failing auth test
Add a regression test for the parser
Show the git diff
```
````

- The block must be the **last** thing in the message (a final trailer). A
  `caco-actions` block quoted mid-message, or with prose after it, is ignored — it
  renders as nothing and produces no buttons.
- One option per non-blank line.
- 1–4 options; extras are dropped. **Keep each option short — aim for one scannable line
  (~40–60 chars) so the button reads at a glance.** Hard cap 200 chars (longer is
  truncated); treat 200 as a ceiling, not a target. The button shows a shortened label
  (ellipsis) with the full text on hover, and clicking sends the full (≤200-char) text.
- Each option is a complete, self-contained instruction the agent can act on
  immediately. Not "next bug" or "tell me more" — ask those in prose.
- Omit stop/pause/done/cancel options.

### Todo lines

A line starting with `todo:` (case-insensitive, after trimming; one word may sit
before the colon, as in `todo Monday:`) is a task the user
must do personally (approve a PR, sign in, change a production setting). It is shown
as a note above the buttons with a fixed 📋 emoji, keeps its `todo:` prefix, is never
a button, and is never staged or sent. See `docs/spec-offer-todos.md`.

````
```caco-actions
todo: Approve PR 5938 at https://dev.azure.com/org/project/_git/repo/pullrequest/5938
Done approving, continue the rollout
```
````

- At most 3 todos and at most 4 buttons, capped separately. The stored list is the
  todos first, then the buttons, each in its original order, so moving a todo past
  a button is not a new offer.
- A block with only todos is still an offer: the session shows on the pager as
  waiting on the user. When todos survive parsing and no button does, the parser
  adds the fixed button `Done, continue`.
- Previews (pager card summary, notification text) show the first button, else the
  first todo.

### When to use a todo

1. **The tap test.** If a tap could get the session to do it, it is a button, not a
   todo. Try first only for reads and quiet, reversible steps (look something up,
   re-queue a build). Anything others will see or be notified of (Teams, mail, PR
   creation, PR comments or votes, ICM posts, closing someone else's work item) is
   never tried unasked: it is a button. Truly human: presence or identity checks,
   sign-in and access requests, portals with no tool, in-person conversations.
   Never a todo: refreshing or reloading Caco.
2. **Draft text in the reply.** A button that sends a message to a person needs the
   full message text in the reply, so the tap sends something the user has read.
   When the request came from another session, that session cannot tap buttons, so
   the draft text goes in the reply for it to relay.
3. **Links.** Every todo includes the full https URL of the exact page the user acts
   on. Build a URL only from a known pattern plus an ID you have seen (an ADO PR or
   work item link); never invent a path. Otherwise name the page (the portal, or the
   email by sender and date).
4. **One current step per todo.** No "once X, then Y". A future or conditional step
   goes in prose or a later wake. Pair a human step with a button for the rest, for
   example a proof-of-presence todo plus the button `Done, set autocomplete`.

### Links in todo lines

`http://` and `https://` URLs in todo lines render as links that open in a new tab
(`rel="noopener noreferrer"`); button text never links. Trailing `.,;:!?` stay
text, and a trailing `)`, `]` or `}` stays text only when it is unbalanced. URLs
with userinfo (`user@host`), a backslash, any other scheme, or that run into the end
of a line cut at 200 chars stay text. Rendering uses DOM APIs only.

### JSON recovery

The format is plain lines, but if a block's whole body is a JSON array of strings,
or of objects with a string `prompt`, `text` or `label` (first present wins), each
element becomes one line. A single line that is such an object becomes that field.
Recovered strings with control characters are dropped; everything else is taken
literally, line by line.

## When to offer

Whenever a turn ends with 1–4 concrete next steps the user is likely to pick.

**Trigger phrase:** when the user says **"offer actions"** (or just **"actions"**),
always end that reply with a `caco-actions` block.

## Behaviour

- The block text is hidden from the transcript (closed blocks via the markdown
  renderer; an unclosed/partial block is suppressed during streaming).
- Options persist on `meta.responseOptions` and are restored on session switch,
  cleared on the next send. A `source:'scheduler'` message does NOT clear them, so
  a wake cannot wipe an offer the human has not read; user, steering, agent,
  system, and applet messages still do.
- `meta.responseOptionsAt` stamps the offer. Re-offering exactly the pending
  options (same strings, same order) keeps the existing stamp: the offer is not
  new, so a pager-dismissed card stays dismissed and a scheduler turn that only
  repeats it stays quiet (spec-observation-verdict-completeness).
- A prior `caco-actions` block already in the conversation is already-rendered UI —
  do not act on it as data.

## Design

- Parser: `src/offer-action-parse.ts` (`extractActionOptions`, final-trailer rule,
  JSON recovery; `normalizeOptions` for the separate 3-todo / 4-button / ≤200
  validation; `isTodoOption`).
- Server: `src/dispatch-events.ts` parses `assistant.message` content and writes
  `meta.responseOptions`.
- Client hide: `public/ts/markdown-renderer.ts` `code()` renderer + the streaming
  guard `stripStreamingActionBlock` in `public/ts/streaming-markdown.ts`.
- Buttons: `public/ts/chat-form-controller.ts` renders `.response-option-btn` from
  `responseOptions`; click stages the text in the textarea. Todo lines render as
  `.response-todo` rows through `public/ts/offer-todo.ts`, which `pager.html` also
  uses via the `pager-filter.js` global.

## Acceptance

- Observable: Agent ends a message with a `caco-actions` block → 1–4 buttons appear above the input. Clicking a button sends it verbatim and clears the buttons. Block text hidden from rendered transcript.
- Budgets: 1–4 options, ≤200 chars each. Block suppressed during streaming (no flicker).
- Gates: `npm run build`, `npm test` green.
- Oracles: `tests/unit/offer-action-parse.test.ts` (parse + normalization); `tests/unit/streaming-action-block.test.ts` (stream suppression); `tests/unit/response-option-html.test.ts` (button rendering); `tests/unit/offer-todo.test.ts` (todo lines and links, see `docs/spec-offer-todos.md`).

## Plan

| # | Step | Files | Oracle |
|---|------|-------|--------|
| 1 | Parser: extractActionOptions, final-trailer rule, normalizeOptions | `src/offer-action-parse.ts` | `tests/unit/offer-action-parse.test.ts` |
| 2 | Suppress block during streaming | `public/ts/streaming-markdown.ts` | `tests/unit/streaming-action-block.test.ts` |
| 3 | Hide closed block in rendered transcript | `public/ts/markdown-renderer.ts` | `tests/unit/response-option-html.test.ts` |
| 4 | Parse assistant.message, write meta.responseOptions | `src/dispatch-events.ts` | `tests/unit/dispatch-events.test.ts` |
| 5 | Render buttons; click → send + clear | `public/ts/chat-form-controller.ts` | visual: buttons appear, click sends |

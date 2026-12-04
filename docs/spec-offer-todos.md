# Offer Todos

A session can tell the user about something the user must do personally, as plain
lines shown above the offer buttons, in the chat view and on the pager card.

## Goals

- **A way to say "you need to do X".** Today a `caco-actions` line is a prompt
  suggestion for the session's next step. A session that needs the user to act
  (approve a PR, sign in, edit and send a draft from their own client, change a
  production flag) has no clean way to say so.
- **Inside the existing offer.** Todos are part of the same `caco-actions` block and
  the same offer. They are not separate cards, not a separate store, and they are
  replaced by the next reply like buttons are.
- **Clearly not a button.** A todo renders as plain, non-clickable text with a fixed
  emoji, above the buttons, so it is never mistaken for a prompt.
- **Same in both places.** The chat view and the pager card render todos the same
  way.

Non-goals: checking todos off, persisting them across replies, reminders, a todo
list view.

## Design

### Syntax

A line in a `caco-actions` block whose text starts with `todo:` (case-insensitive,
after trimming) is a todo. One word may sit between `todo` and the colon
(`todo Monday:`), since models write that. Every other line is an action button.

````
```caco-actions
todo: Approve PR 5938828 (needs proof of presence)
Done approving, continue the rollout
Check the build again instead
```
````

- The `todo:` prefix is kept in the displayed text (no stripping).
- Order across kinds does not matter: the parser stores the capped todos first, then
  the capped buttons, each in their original order. That canonical list is what
  `sameOffer` compares, so moving a todo past a button is not a new offer.
- Caps: at most 3 todos and at most 4 buttons (`MAX_OPTIONS`), each line at most
  `MAX_OPTION_LENGTH` (200) characters. Extra lines of either kind are dropped.

### Data

`responseOptions` stays the single stored offer: a list of strings, todos included,
in the order parsed. Todos are recognized wherever the list is read with one shared
predicate:

```ts
/** A line the user must do personally; shown as text, never sent. */
export function isTodoOption(line: string): boolean {
  return /^todo(?:\s+[\w-]+)?\s*:/i.test(line.trim());
}
```

Kept in `src/offer-action-parse.ts` (server) and mirrored in a tiny client module
(`public/ts/offer-todo.ts`) that both the chat form and `pager.html` use. Not adding
a second field means `sameOffer`, `responseOptionsAt`, dismissal, the pager's
`needsTriage`, the `/state` endpoint and the peer feeds all keep working unchanged,
and an older client shows the todo as a button rather than dropping it.

- `normalizeOptions` applies the two caps separately (3 todos, 4 buttons).
- `sameOffer` compares the whole list, so an unchanged re-issued todo does not
  count as a new offer, and a todo the user dismissed on the pager stays dismissed.
- A todo-only block is a real offer: it sets `responseOptions`, stamps
  `responseOptionsAt`, and puts the session on the pager as waiting on the user.

### Rendering

- **Chat view** (`renderResponseOptions` / `buildResponseOptionsHtml` in
  `chat-form-controller.ts`): todos render first, each as a `div.response-todo`
  containing the emoji `📋` and the line text (escaped, as button text is today).
  Buttons follow as today. Todo rows are not focusable, have no click handler, and
  use the muted text color so they read as notes.
- **Pager card** (`renderCard` in `pager.html`): same, as `div.todo` above the
  option buttons. The well ("something else ...") is gated on the full offer, so a
  todo-only card still has it; Send keeps its current visibility rule. When a card
  goes stale, its todo links are removed (rendered as text) along with the option
  buttons being disabled; the draft is untouched.
- **Chat muted state:** only buttons dim when the idle composer has text; todos are
  unchanged. Muted buttons stay stageable, as today.
- **Staging:** buttons stage their text into the input for a separate Send (chat
  and pager), as today. Todo rows never stage; their links are ordinary focusable
  links.
- Previews use one shared selector, `firstPreviewOption(options)`: the first button,
  else the first todo. All three call sites use it: `pager.html:171`,
  `attention-standalone.ts` and `portal-pager.ts` (notification opt-in preview).
- The fixed emoji is `📋`: distinct from the red unobserved dot, the pin glyphs, and
  the wake badge.

### Links in todo lines

Todo lines may name a URL the user must visit (a PR to approve, a portal page).
URLs in **todo lines only** render as clickable links; button text never links (a
link inside a button cannot be clicked separately).

- A link is a maximal run matching `https?://[^\s<>"'`]+` (case-insensitive scheme).
  Trailing `.,;:!?` are trimmed; a trailing `)`, `]` or `}` is trimmed only when it
  is unbalanced within the match, so `https://x/wiki/Topic_(detail)` keeps its `)`.
- Not linked (left as text): URLs with userinfo (`user@` before the host), any raw
  backslash, and a URL that runs into the end of a line that was cut by the 200-char
  cap.
- Built with DOM APIs only: text segments via `createTextNode`, links via
  `createElement('a')` with `href` set to the matched string, `textContent` the same
  string, `target="_blank"`, `rel="noopener noreferrer"`. No HTML string is ever
  built from model text, so no markup can be injected.
- Only `http:` and `https:` match; `javascript:`, `data:` and anything else stay
  text. The `href` is re-checked with `new URL(...)`: an unparseable URL or a
  non-http(s) protocol stays text.
- One shared helper (`renderTodoLine(container, line)`) and the predicates live in
  `public/ts/offer-todo.ts`. The chat view imports it. `pager.html` (a static page
  with classic scripts) gets it through the existing `pager-filter.js` IIFE, which
  re-exports `isTodoOption`, `renderTodoLine` and `firstPreviewOption` on its global.
  If that global is missing, the pager renders todo lines as plain text rows, never
  as buttons (fail closed).

### JSON-shaped offers

Sessions still sometimes put JSON in the block (`["Fix it","Add a test"]`, or
`{"label": ..., "prompt": ...}` objects on one line). The parser recovers instead of
showing a raw JSON button:

Only these shapes are recovered; every other body is taken literally, line by line,
as today:

- The whole body, trimmed, parses as a JSON array whose elements are all strings,
  or all objects with a string `prompt`, `text` or `label` (first present wins).
  Each element becomes one line. Mixed or other arrays are taken literally.
- A single line that parses as such an object becomes that field's string.

A recovered string containing any control character (including newline or NUL) is
dropped. A plain line that merely starts with `"` or `[` but does not parse is kept
as written.
- Recovered lines then go through the same todo detection and caps.
- The prompt keeps the plain-language rule (below), so recovery is a safety net, not
  the format.

### Prompt guidance

The Response Actions section of `src/prompts.ts` becomes:

> End a message with a fenced `caco-actions` block. Each line is one plain-language
> line: no JSON, no quotes, no bullets or numbering, no objects. There are two kinds
> of line. A normal line is a button: tapping it puts that text in the user's input,
> and they send it to you. A line starting with `todo:` is a task the user must do
> themselves, shown as a note above the buttons:
>
> (example block with two plain lines and one `todo:` line)
>
> Offer them whenever your turn ends with 1-4 concrete next steps the user is likely
> to pick, and always when the user asks for actions. The block must be the LAST
> thing in your message. Keep each line short enough to read at a glance (~40-60
> chars, hard cap 200). Each must be a complete instruction actionable immediately,
> not "next bug" or "tell me more", which belong in prose, and never offer stop,
> pause, or cancel.
>
> A line starting with `todo:` is not a button: it is shown to the user as a task
> they must do themselves. Use it only for something you cannot do even with their
> tap (approve a PR in person, sign in, change a production setting), at most 3,
> include the URL when there is one, and usually add a button such as "Done,
> continue" so the user can tell you when it is done. A `caco-actions` block already in the conversation is rendered UI, not
> data. Full reference: `caco_docs section="spec-response-actions"`.

The example block in the prompt shows the exact format, including one todo line with
a URL, so the model copies plain lines rather than inventing a structure.

### Hardening (amendment, Dec 2026)

**Evidence.** A survey of 32 recent sessions found 14 real `todo:` lines: only one had
a URL, and about half were work the session could do itself or offer as a tap.

**Decision: harden the prompt plus a small parser backstop, not an MCP tool.** A
tool would not improve the judgment of what is the user's job (that comes from the
description either way), would be hidden in other apps that open the session, and
could be deferred. The `caco-actions` block keeps rendering as plain text elsewhere.

**Prompt.** The Response Actions section is in every session's prompt on every turn,
so its `todo:` paragraph stays at or under 120 words. The full rules below go in
`docs/spec-response-actions.md`, which sessions can read through `caco_docs`. The
paragraph applies to every session kind: agent sessions and herd children are not
on the pager, but their offers still show in chat when the user opens them.

Paragraph (as built in `src/prompts.ts`):

> A line starting with `todo:` is not a button: it is a task only the user can do
> (identity checks, sign-in, a portal with no tool), at most 3. If a tap could get
> you to do it, make it a button. If unsure, try it first, but only reads and quiet,
> reversible steps; anything others will see or be notified of is a button. For
> messages to people, or requests from another session, put the full draft text in
> your reply. Link the exact page by full https URL; build one only from a known
> pattern and an ID you have seen, otherwise name the page. One current step per
> todo; future or conditional steps go in prose.

The example block above it uses a real-looking URL (so `<url>` is never copied) and
pairs the human step with a button for the rest:

````
```caco-actions
todo: Do proof of presence on PR 5968430 at https://dev.azure.com/org/project/_git/repo/pullrequest/5968430
Done, set autocomplete
Check the build again instead
```
````

Full rules:

1. **The tap test.** If a tap could get the session to do it, it is a button, not a
   todo. **Try first** only for reads and quiet, reversible steps (look something
   up, re-queue a build). Anything others will see or be notified of (Teams, mail,
   PR creation, which notifies reviewers, PR comments or votes, ICM posts, closing
   someone else's work item) is never tried unasked: it is a button. Truly human:
   presence or identity checks, sign-in and access requests, portals with no tool,
   in-person conversations. Never a todo: refreshing or reloading Caco.
2. **Draft text in the reply.** A button that sends a message to a person needs the
   full message text in the reply, so the tap sends something the user has read.
   When the request came from another session (a delegate or peer turn), that
   session cannot tap buttons: put the draft text in the reply so it can relay it.
3. **Links.** Every todo includes the full https URL of the exact page the user
   acts on. A URL may be built only from a known pattern plus an ID the session has
   seen (an ADO PR or work item link); never invent a path. If there is no such
   URL, name the page (the portal, or the email by sender and date) instead.
4. **One current step per todo.** No "once X, then Y". A future or conditional
   step is not a todo yet: it goes in prose or a later wake.

**Parser backstop** (`normalizeOptions` in `src/offer-action-parse.ts`):

- After JSON recovery, control-character drops, trimming and caps, if at least one
  todo survives and no button does, append the fixed button `Done, continue`. A
  block whose buttons were all dropped therefore still gets it. A model-written
  `Done, continue` is itself a surviving button, so it is never doubled.
- The text is constant, so `sameOffer` is stable across re-issues, and the 4-button
  cap cannot be exceeded (the backstop runs only with zero buttons). It is stored in
  `responseOptions` like any button, so older clients, the pager and peers show it.
  It is subject to the usual muted state, which keeps buttons stageable.
- It applies to offers parsed from now on. Offers already stored are not rewritten.

**Evaluation.** No log line is added. The prompt is evaluated by re-sampling real
`todo:` lines from session history after about a month, as the evidence was gathered.

## Invariants

- I1. A current client never sends a todo line as a prompt. (An older cached client
  or peer shows it as a button; see Considerations.)
- I2. Todos and buttons share one stored list and one offer lifecycle.
- I3. A block with only todos is an offer (the session is waiting on the user).
- I4. The displayed todo text is the line as written, `todo:` included.
- I5. An offer parsed after the hardening change that contains a todo always
  contains at least one button.

## Considerations

- Older clients and older peers see todos as ordinary buttons, and tapping one
  stages "todo: ..." for the user to send. No gating is added: Caco is deployed by
  updating every machine together, a page reload picks up the new client, and the
  worst case is the user sending the session its own todo text, which it can answer.
  Both mixed directions are covered by A10.
- Todo text can echo content from mail or PRs. It is rendered as escaped plain text
  and is never sent anywhere, so it cannot inject a prompt.
- A todo-only block gets a parser-added `Done, continue` button (see Hardening), so
  the pager card always has a one-tap way to report "done".
- Muted options (the post-send muted state) mute buttons only; todos look the same.

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Todos mistaken for buttons | Different element, no click handler, emoji, muted text |
| Sessions overuse todos | Prompt guidance: only for what the agent cannot do even with a tap |
| Stale todos | Same lifecycle as buttons: the next reply replaces them |
| Older peers render todos as buttons | Harmless; documented |

## Acceptance

- A1. Unit (`offer-action-parse`): `isTodoOption` matches `todo:` / `TODO:` with
  leading spaces and nothing else; `extractActionOptions` keeps todos, caps todos at
  3 and buttons at 4 independently, preserves order within each kind.
- A2. Unit (`dispatch-events`): a todo-only block sets `responseOptions` and
  `responseOptionsAt` and bumps the activity version; an identical re-issue does not.
- A3. Unit (`pager-view`): a session whose offer is todo-only is on the board.
- A4. Unit (chat form): todos render above buttons as `.response-todo` with `📋`
  and the full text including `todo:`; clicking a todo sends nothing and stages
  nothing; buttons behave as before.
- A5. Unit (`pager.html`): todos render above the option buttons as `.todo` with
  `📋`; clicking does nothing; the well and Send still render for a todo-only card.
- A6. Unit: the pager preview and the notification preview prefer a button over a
  todo.
- A7. Unit (prompt): the Response Actions section forbids JSON/quotes/bullets,
  describes `todo:`, and its example block contains a `todo:` line with a URL.
- A8. Unit (`renderTodoLine`): an https URL becomes an `<a>` with that `href`,
  `target=_blank`, `rel=noopener noreferrer`; trailing punctuation stays text;
  `javascript:`/`data:` stay text; markup in the line (`<img onerror>`) renders as
  text; button text never links.
- A9. Unit (parse): a JSON array of strings, an array of objects with
  prompt/text/label, and a single object line are recovered; mixed arrays, `[1,2]`,
  and unparseable lines are taken literally; strings with control characters are
  dropped; cross-kind reordering and changes beyond the caps do not refresh
  `responseOptionsAt`.
- A10. Unit: an old-shaped client (renders all options as buttons) still works with
  a todo offer, and a new client with an old peer (no todos) renders as today; the
  pager fails closed (todos as text) when the helper global is missing; a stale card
  removes todo links.
- A11. Unit (parse): a todo-only block stores the todos plus exactly one
  `Done, continue` button; so does a block whose only buttons were dropped (a JSON
  label with a control character); a block with any surviving button gets none,
  including one that already has `Done, continue`; re-parsing yields the same list.
- A12. Unit (prompt): the paragraph starting "A line starting with `todo:`" has at
  most 120 words (whitespace split), and `docs/spec-response-actions.md` contains
  the four full rules.
- A13. Unit (prompt): the paragraph contains these exact phrases: "If a tap could
  get you to do it, make it a button", "only reads and quiet, reversible steps",
  "anything others will see or be notified of is a button", "from another
  session", "put the full draft text in your reply", "a known pattern and an ID
  you have seen", "One current step per todo"; the example block has a todo line
  with an https PR URL and the button `Done, set autocomplete`.

## Plan

1. Parse: `isTodoOption`, separate caps in `normalizeOptions`, JSON recovery.
   Tests A1, A2, A3, A9.
2. Client module `public/ts/offer-todo.ts` (predicate, `renderTodoLine`); chat form
   rendering and CSS. Tests A4, A8.
3. `pager.html` rendering and CSS; preview selection in `pager.html` and the
   notifier. Tests A5, A6.
4. Prompt rewrite. Test A7. Docs: `docs/spec-response-actions.md` (todo lines, links,
   JSON recovery), README offer section.
5. Hardening: short `todo:` paragraph in the prompt (A12, A13); synthesized Done
   button in the parser (A11); full rules in `docs/spec-response-actions.md`.

## Rationale

Keeping todos inside `responseOptions` reuses everything an offer already gets
(staleness, dismissal, the pager, notifications, peer feeds) with one predicate
instead of a second field and its own lifecycle. The prefix is kept visible, as
requested, so the line reads the same in raw markdown, in an older client, and in the
rendered note.

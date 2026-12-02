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
after trimming) is a todo. Every other line is an action button, as today.

````
```caco-actions
todo: Approve PR 5938828 (needs proof of presence)
Done approving, continue the rollout
Check the build again instead
```
````

- The `todo:` prefix is kept in the displayed text (no stripping).
- Order within the block does not matter: todos always render first, in their
  original order, then the buttons in theirs.
- Caps: at most 3 todos and at most 4 buttons (`MAX_OPTIONS`), each line at most
  `MAX_OPTION_LENGTH` (200) characters. Extra lines of either kind are dropped.

### Data

`responseOptions` stays the single stored offer: a list of strings, todos included,
in the order parsed. Todos are recognized wherever the list is read with one shared
predicate:

```ts
/** A line the user must do personally; shown as text, never sent. */
export function isTodoOption(line: string): boolean {
  return /^todo:/i.test(line.trim());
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
  option buttons. The well ("something else ...") and Send still appear when there
  is any todo or button.
- The pager's "first option" preview (`pager.html:171`) and the notification body's
  opt-in preview use the first **button** when there is one, else the first todo.
- The fixed emoji is `📋`: distinct from the red unobserved dot, the pin glyphs, and
  the wake badge.

### Prompt guidance

One sentence added to the Response Actions section of `src/prompts.ts`:

> A line starting with `todo:` is shown to the user as a task they must do
> themselves (not a button); use it only for things you cannot do even with their
> tap, keep it short, and pair it with a button such as "Done, continue".

## Invariants

- I1. A todo line is never sent as a prompt, from any client.
- I2. Todos and buttons share one stored list and one offer lifecycle.
- I3. A block with only todos is an offer (the session is waiting on the user).
- I4. The displayed todo text is the line as written, `todo:` included.

## Considerations

- Older clients and older peers see todos as ordinary buttons. Tapping one sends
  "todo: ..." as a prompt; that is a harmless degradation and disappears once every
  machine is updated.
- Todo text can echo content from mail or PRs. It is rendered as escaped plain text
  and is never sent anywhere, so it cannot inject a prompt.
- A todo-only block leaves the user no one-tap way to report "done" from the pager
  card; the well still works, and the prompt guidance asks for a "Done" button.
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
- A7. Unit (prompt): the Response Actions section mentions `todo:`.

## Plan

1. Parse: `isTodoOption`, separate caps in `normalizeOptions`. Tests A1, A2, A3.
2. Client predicate module `public/ts/offer-todo.ts`; chat form rendering and CSS.
   Test A4.
3. `pager.html` rendering and CSS; preview selection in `pager.html` and the
   notifier. Tests A5, A6.
4. Prompt sentence. Test A7. Docs: `docs/spec-response-actions.md` (todo lines),
   README offer section.

## Rationale

Keeping todos inside `responseOptions` reuses everything an offer already gets
(staleness, dismissal, the pager, notifications, peer feeds) with one predicate
instead of a second field and its own lifecycle. The prefix is kept visible, as
requested, so the line reads the same in raw markdown, in an older client, and in the
rendered note.

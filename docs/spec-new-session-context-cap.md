# New-session context cap for high-cost models

**Status:** draft

## Goals

- **Cheaper long sessions by default.** A session on a high-cost model with a 1M window
  can grow to 500k+ tokens. Every cache rebuild (a 5+ minute pause, a tool re-enable, a
  restart) then rewrites the whole prompt: about 250 credits on `claude-opus-5.5` per
  rebuild. Session `b7eebb7e` spent 88% of its 23,588 credits on rebuilds, 120 of them
  at full size, and tipped the cost breaker on 12/22.
- **New sessions only.** A new session on a high-cost model starts with a context cap
  (default 400k tokens), so the runtime compacts earlier. Existing sessions keep what
  they have.
- **Easy to undo.** `/caco.session-context-window` already raises or clears a cap per
  session. A new command sets the default for future sessions.

Non-goals: changing existing sessions; caps on low or medium models; a quality measure
for compaction (capability may degrade a little on very long tasks; not measured here).

## Background

- `/caco.session-context-window` (spec-session-context-window) stores
  `contextBudgetTokens` in session meta and turns it into the SDK's
  `infiniteSessions.backgroundCompactionThreshold` (budget / window, clamped to
  0.05..0.94) on every resume.
- `SessionManager.create()` passes no `infiniteSessions` today; a new session always
  starts at the SDK default (compaction at about 80% of the window).
- Models carry `modelPickerPriceCategory`: `low | medium | high | very_high` (the picker
  colors). Current models over 400k: `claude-opus-5.5` (high, 1M),
  `claude-sonnet-5.5` / `claude-sonnet-5` (medium, 936k), `mai-code-2*` (low, 1.05M).
  High and very-high GPT models have 272k windows, so a 400k cap does not touch them.

## Design

### Which sessions get the cap

At `create()`, a new session gets `contextBudgetTokens = cap` when all hold:

1. It is a new session, not a fork (see Forks) and not a re-creation of an existing one.
2. The model's price category is `high` or `very_high`. BYOK models have no category
   and are never capped.
3. The model's effective window (`tokenLimitsForModel`, the same denominator
   `/caco.session-context-window` uses) is larger than the cap. A cap at or above
   the window is pointless and is skipped.
4. The default is not turned off.

This covers every way a session is created: the new-chat form, `create_caco_session`,
herd children, peer-created sessions.

### Applying it

- `create()` computes the cap before `client.createSession`, passes
  `infiniteSessions: { backgroundCompactionThreshold }` (same `thresholdForBudget` math
  as resume), and writes `meta.contextBudgetTokens = cap` right after the session id
  is known, in the same write that creates the meta.
- From then on it is an ordinary per-session budget: resume re-applies it, the footer
  shows it, and `/caco.session-context-window` lists it as `current` and can raise or
  clear it (clearing restores the SDK default for that session).
- A model switch later neither adds nor removes the cap; the stored budget is
  recomputed against the new model's window on recreate, as today.

### Forks

A fork carries the parent's history, which may already be larger than the cap; capping
it would compact on the first turn. A fork inherits the parent's `contextBudgetTokens`
(or none) and never gets the default.

### The default setting

- Preference `newSessionContextCap` in `web-preferences.json`, written only through
  `POST /api/preferences` (validated: a positive token count, or `0` for off). Absent
  means the built-in default, 400,000.
- Slash command `/caco.session-large-context-default`, in the
  `/caco.session-context-window` style:
  - No argument opens a picker: `200k`, `400k (default)`, `600k`, `800k`,
    `Off (full window)`, with the current value marked.
  - A flat argument works too: `400k`, `600000`, `off`, `default`.
  - A toast confirms: "New high-cost sessions start capped at 400k. Existing sessions
    are unchanged."
- It applies only to sessions created afterwards.

## Invariants

- I1. No existing session's `contextBudgetTokens` is changed by this feature.
- I2. Only new, non-fork sessions on `high` / `very_high` models with a window larger
  than the cap get it.
- I3. A capped session's stored budget and the threshold applied at create are the
  same value, so create and later resumes agree.
- I4. The threshold stays inside 0.05..0.94 (shared `thresholdForBudget`).

## Considerations

- **Quality.** Compaction summarizes older turns; a session doing a long, detail-heavy
  task may lose detail earlier. 400k is still twice the 200k window most models have.
- **Medium models with 1M windows.** Sonnet (medium, 936k) is not capped by this rule
  even though its cache writes cost real credits at that size. See open questions.
- **Discoverability.** The footer already shows the budget. A user who needs the full
  window uses `/caco.session-context-window`.
- **Category drift.** Categories come from the model catalog; if a model is
  re-categorized, only sessions created afterwards are affected.

## Open questions for review

1. Gate on price category, or on cache-write cost (credits per rebuild at the cap)?
2. Should medium models with windows over 400k (Sonnet) be included?
3. Command name: `/caco.session-large-context-default` vs `/caco.context-window-default`.
4. Is 400k the right default, or should it be a fraction of the window (40%)?

## Acceptance

- A1. Unit (create): a new session on a `high` model with a 1M window is created with
  `infiniteSessions.backgroundCompactionThreshold = 400k / W` and meta
  `contextBudgetTokens = 400000`.
- A2. Unit (create): no cap for a `medium` or `low` model, for a high model whose window
  is at most the cap, for a BYOK model, and when the preference is `0`.
- A3. Unit (fork): a fork inherits the parent's budget (or none), never the default.
- A4. Unit (resume): a capped session's resume applies the same threshold as create.
- A5. Unit (preferences): `newSessionContextCap` accepts positive integers and `0`;
  rejects others; absent means 400,000.
- A6. Unit (command): `/caco.session-large-context-default` parses `400k`, `600000`,
  `off`, `default`; the picker marks the current value.
- A7. Existing sessions: no meta write to `contextBudgetTokens` outside create.

## Plan

1. `create()`: compute the cap, pass `infiniteSessions`, write meta. A1, A2, A4.
2. Fork path: inherit the parent's budget. A3.
3. Preference field and validation in `updatePreferences`. A5.
4. Slash command and picker. A6.
5. Docs: README slash command table, spec-session-context-window cross-reference.

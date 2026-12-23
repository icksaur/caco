# New-session context cap for expensive-to-rebuild models

**Status:** implemented

## Goals

- **Cheaper long sessions by default.** A session on a 1M-window model can grow to 500k+
  tokens. Every cache rebuild (a 5+ minute pause, a tool re-enable, a restart) then
  rewrites the whole prompt. Session `b7eebb7e` (`claude-opus-5.5`) spent 88% of its
  23,588 credits on rebuilds, 120 of them full size, about 250 credits each at its
  size, and tipped the cost breaker on 12/22.
- **New sessions only.** A new session whose model would be expensive to rebuild at a
  full window starts with a context cap, so the runtime compacts earlier. Existing
  sessions keep what they have.
- **Easy to undo.** `/caco.session-context-window` raises or clears the cap on one
  session. `/caco.context-window-default` sets or turns off the default for future
  sessions.
- **Follows the catalog.** The rule is computed from each model's window and price, so a
  future model qualifies (or not) without a code change.

Non-goals: changing existing sessions; a quality measure for compaction (capability may
degrade a little on very long tasks; not measured here).

## Background

- `/caco.session-context-window` (spec-session-context-window) stores
  `contextBudgetTokens` in session meta and turns it into the SDK's
  `infiniteSessions.backgroundCompactionThreshold` (`thresholdForBudget`: budget /
  window, clamped to 0.05..0.94) on every resume. Before this change, `create()` passed
  no `infiniteSessions`, so a new session always started at the SDK default (compaction
  at about 80% of the window).
- The window is the pinned tier's window (`tokenLimitsForModel`), the same denominator
  the SDK enforces and `/caco.session-context-window` uses.
- The catalog gives each model an input price per million tokens. A cache write costs
  1.25 times the input price: observed on `claude-opus-5.5` (input 400 credits/Mtok,
  388k-token cache write billed 194 credits, so 500/Mtok).

## Design

### The rule: cost of one full rebuild

For a model with window `W` tokens and input price `P` credits per million tokens:

    fullRebuildCredits = W / 1,000,000 x P x 1.25

A new session gets a cap when `fullRebuildCredits >= 150` **and** the cap would be at
least 200k tokens. A model whose cap would land below 200k starts uncapped: a smaller
working context hurts more than it saves, and users who pick those models own their
cost. Catalog today:

| Model | Window | Full rebuild | Capped | Cap at 40% |
|---|---|---|---|---|
| claude-opus-5.5 / 5.6 | 1M | ~500 cr | yes | 400k |
| claude-sonnet-5.5 / 5 / 5.6 | 936k | ~234 cr | yes | 374k |
| gpt-6-astra | 272k | ~340 cr | no (cap would be 109k) | |
| gpt-6.2-astra / 6.3-astra | 272k | ~272 cr | no (cap would be 109k) | |
| mai-code-2 | 1.05M | ~131 cr | no | |
| other GPT models | 200-272k | under 150 | no | |

The floor also applies to a lower default: at 20%, Opus caps at 200k and Sonnet
(187k) starts uncapped.

The threshold (150 credits), the floor (200k) and the write multiplier (1.25) are
constants in `src/context-budget.ts`.

### The cap: a fraction of the window

The cap is `fraction x W`, rounded to the nearest 1,000 tokens, stored as an absolute
`contextBudgetTokens` in the new session's meta. The default fraction is 0.4. A fraction
of the window keeps the cap meaningful as windows change; storing tokens keeps the
existing per-session budget semantics unchanged.

### Where it applies

Only `SessionState.ensureSession()` creates new sessions (the new-chat form,
`create_caco_session`, herd children and peer creates all go through
`POST /api/sessions` to it). It resolves the default fraction from preferences and
passes it as `CreateConfig.newSessionCapFraction`. `SessionManager.create()` applies it
only when that field is set and no session id was supplied:

- **Reopening a never-messaged session** (`_doResume` calling create with an explicit
  id) never passes the field, so an existing session is never capped by this.
- **Model switch** recreates through resume, which re-applies the stored budget and
  never adds one.
- **Auto model and BYOK models** have no catalog price or window at create time and are
  skipped.

In `create()`: compute the budget, pass `infiniteSessions` with the same
`thresholdForBudget` math as resume, and write `meta.contextBudgetTokens` right after
`ensureSessionMeta` in `publishCreated`. From then on it is an ordinary per-session
budget: resume re-applies it, the footer shows it, and `/caco.session-context-window`
lists it as current and can raise or clear it.

### Forks

A fork inherits the parent's `contextBudgetTokens` (or none) and never gets the default:
its history may already be larger than the cap. The fork route copies the parent's
budget into the fork's meta before the fork's first resume, which applies it.

### Footer for a fresh session

`POST /api/sessions` returns the new session's `contextBudgetTokens`, and the client
sets the footer budget right after the session opens, so the cap shows before any
resume.

### The default setting

- Preference `contextWindowDefault` in `web-preferences.json`: a fraction from 0.05 to
  0.9, or `0` for off. Absent means 0.4. Set through `POST /api/preferences` (invalid
  values are ignored; `null` restores the built-in default).
- Slash command `/caco.context-window-default`, in the style of
  `/caco.session-context-window`:
  - No argument opens a picker: `20%`, `40% (default)`, `60%`, `80%`,
    `Off (full window)`, with the current value marked.
  - A flat argument works too: `40%`, `40`, `0.4`, `off`, `default`.
  - A toast confirms, e.g. "New sessions on expensive models start capped at 40% of the
    window. Existing sessions are unchanged."
- It applies only to sessions created afterwards.

## Invariants

- I1. Default-cap logic never writes `contextBudgetTokens` for an existing session; only
  a new session's create, the fork copy, and an explicit `/caco.session-context-window`
  write it.
- I2. Only a new, non-fork session on a known model whose cap is at least 200k tokens and whose full rebuild is at least 150
  credits gets the default.
- I3. The stored budget and the threshold applied at create are the same value, so
  create and later resumes agree.
- I4. The threshold stays inside 0.05..0.94 (shared `thresholdForBudget`).

## Considerations

- **Quality.** Compaction summarizes older turns; a long, detail-heavy task may lose
  detail earlier. 374-400k is still about twice the 200k most models have.
- **Price changes.** A catalog price or window change can move a model across the
  threshold; only sessions created afterwards are affected.
- **Discoverability.** The footer shows the budget; `/caco.session-context-window`
  raises it per session.

## Acceptance

- A1. Unit (math): `fullRebuildCredits` for 1M at 400/Mtok is 500; `newSessionBudget`
  returns 400,000 at 0.4 for that model, 374,000 for 936k at 200/Mtok, and `undefined`
  for 1.05M at 100/Mtok, for an unknown price or window, and for fraction 0.
- A2. Unit (create): with `newSessionCapFraction` 0.4 and a qualifying model,
  `createSession` gets `infiniteSessions.backgroundCompactionThreshold = 0.4` and meta
  gets `contextBudgetTokens = 400000`; with no fraction, with an explicit session id
  (reopen), or with an unknown model, neither happens.
- A3. Unit (fork route): a fork copies the parent's `contextBudgetTokens`, and has none
  when the parent has none.
- A4. Unit (session state): `ensureSession` passes the preference fraction (default 0.4,
  `0` passes 0).
- A5. Unit (preferences): `contextWindowDefault` accepts 0 and 0.05..0.9, ignores other
  values, and `null` removes it.
- A6. Unit (create route): the response carries `contextBudgetTokens`.

## Plan

1. Math and constants in `src/context-budget.ts`. A1.
2. `CreateConfig.newSessionCapFraction`; `create()` applies it; `publishCreated` writes
   meta. A2.
3. `ensureSession` passes the preference; preference validation. A4, A5.
4. Fork route copies the budget; create route returns it; client sets the footer. A3, A6.
5. `/caco.context-window-default` command and picker.
6. Docs: README slash command table; cross-reference in spec-session-context-window.

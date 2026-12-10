# Tool Pins

Sessions keep re-enabling the same deferred MCP tools. On the laptop, session
history holds 769 `caco_enable_tools` calls, led by `mail-SearchMessages` (135),
`workiq-ask` (102) and `ADO-repo_pull_request` (98). Each re-enable costs an extra
request and a prompt-cache rewrite. This spec counts re-enables, lets the user pin a
tool so it is never deferred, and suggests pins in the message the user already sees
after a re-enable.

## Goals

- **Count re-enables per tool** over a sliding month.
- **Pin a tool with a slash command**, `/caco.pin-mcp-tool <tool>`. A pinned tool is
  loaded in every new and resumed session, even when its server is deferred or the
  tool is auto-deferred.
- **Suggest pins where the user already looks.** The `[system:autocontinue]` message
  after a re-enable lists the top tools worth pinning.
- No applet or other new UI.

Non-goals: per-session pins, syncing pins across instances, auto-pinning.

## Design

### Re-enable counts

New store `src/tool-enable-stats.ts`, persisted at `~/.caco/tool-enable-stats.json`:

```json
{ "version": 1, "weeks": { "2026-12-07": { "workiq-ask": 31, "mail-SearchMessages": 40 } } }
```

- Keys of `weeks` are the UTC Monday that starts each week. At most 4 weeks are
  kept: the current one and the 3 before it. Older weeks are dropped on every write.
- "This month" means the sum over the kept weeks.
- `recordEnables(keys)` adds 1 per key, called from the `caco_enable_tools` success
  path with the keys actually enabled (not the names as typed, not discovery calls).
- Writes are batched (every 2 s and on shutdown, like the safety ledger) and use
  `renameWithRetry`. A failed write logs and is retried; it never throws into the
  tool call.
- Every read (month totals, top list, hint) prunes to the current 4 UTC weeks
  against the clock, so expired weeks never count even when nothing was recorded.
- **Backfill.** When the file does not exist at startup, scan
  `~/.copilot/session-state/*/events.jsonl` once, in the background, for the last 28
  days. Count only proven enables: pair each `caco_enable_tools` start with its
  completion by `toolCallId`, take the start timestamp, and take the canonical keys
  from a successful result (`Enabled N tool(s): k1, k2...`). Names as typed, failed
  calls, discovery calls and unpaired records are skipped. Live enables recorded
  while the scan runs are buffered and merged into the scan result before the first
  write, so neither overwrites the other. Then the file is written and the scan never
  repeats. A failed scan leaves the store empty (plus any live enables).

### Pins

New store `src/tool-pin-store.ts`, persisted at `~/.caco/pinned-tools.json`: a
sorted list of tool keys (the same key space as `excludedTools`).

- **Effect.** At both seeding seams in `session-manager.ts` (create and resume),
  pinned keys are removed from `seededExclusions` after the manual-defer and
  auto-defer sets are added. A pin therefore wins over both. Policy-disabled builtins
  are never removed (a pin cannot enable the shell family).
- **Live defer respects pins.** `setServerDeferred` (the applet's server toggle,
  applied live to active sessions) skips pinned keys, so a pin is never deferred in a
  running session either.
- **Current session.** Pinning also enables the tool in the session where the command
  was typed, if it is deferred there, through a non-continuing variant of the enable
  path: it updates exclusions but does not add to `pendingTools`, since no tool-call
  turn exists to consume them (otherwise it would hold the restart gate or fire a
  stray auto-continuation). Other live sessions pick it up at their next create or
  cold resume.
- The auto-defer latch is not changed. Unpinning restores the normal verdict at the
  next seam.

### Slash commands

- `/caco.pin-mcp-tool <tool>`: pins. `<tool>` is the full key (`workiq-ask`) or a
  bare name that resolves to exactly one known MCP key. Unknown or ambiguous names,
  and policy-disabled builtins, are refused with a message listing close matches.
- `/caco.pin-mcp-tool` with no argument: shows the pinned tools and the top 10
  re-enabled tools this month with their counts.
- `/caco.unpin-mcp-tool <tool>`: removes a pin.
- Both are client commands in `command-registry.ts` calling new routes
  `GET /api/tool-pins` and `POST /api/tool-pins` (`{ action: 'pin'|'unpin', tool,
  sessionId? }`). The POST requires the human UI token (`X-Caco-Human`), like other
  human-only actions, so a session cannot pin tools for itself.
- Results show as a toast plus a short system line in chat.

### The suggestion

`buildContinuationPrompt` appends a hint when there are candidates: tools with more
than 20 re-enables this month that are not pinned, top 3 by count (ties by key).

```
Enabled tools are now available for this request: workiq-ask. Continue the task you were working on using them.

For the user, no action needed by you: these tools were re-enabled more than 20 times this month. Pin them so they stay loaded:
/caco.pin-mcp-tool mail-SearchMessages (re-enabled 135 times)
/caco.pin-mcp-tool workiq-ask (re-enabled 102 times)
/caco.pin-mcp-tool ADO-repo_pull_request (re-enabled 98 times)
```

- Shown on every enable continuation while candidates exist; it adds only to a turn
  that already busts the cache.
- The threshold (20) and count (3) are constants in `config.ts`.

## Invariants

- I1. A pinned key is never in a session's seeded exclusions, unless it is
  policy-disabled.
- I2. Only a human-token request can pin or unpin.
- I3. Counts never include weeks older than the 4 kept buckets.
- I4. The hint never lists a pinned tool.

## Considerations

- Each pinned tool adds its definition to every turn of every session, from a few
  hundred to about 1,500 tokens. Pinning only tools re-enabled 20+ times a month
  keeps this below what the re-enables cost.
- Counts and pins are per instance. Each devbox learns its own.
- A pinned tool whose server is removed is simply absent; the pin stays and is
  reported as "not available" in the no-argument listing.
- The hint text also reaches the model. "No action needed by you" keeps it from
  trying to pin anything (it cannot: I2).

## Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Too many pins bloat every turn | Threshold of 20; the listing shows counts so the user sees the value |
| Backfill scan is slow on a large history | Runs once, in the background, only when the store is absent |
| Bare-name pin hits the wrong server | Ambiguous names are refused |
| A session pins tools for itself | Human token required |

## Acceptance

- A1. Unit (stats): enables land in the current UTC-Monday bucket; a fifth week
  drops the oldest; the month total sums the kept weeks; discovery calls count
  nothing; advancing the clock past 4 weeks with no new enable drops expired weeks
  from every read.
- A2. Unit (backfill): a fixture `events.jsonl` seeds only successful enables inside
  28 days, by canonical key from the result text, into the right weeks; bare or
  `builtin:` typed names, failed calls and unpaired starts count nothing; a live
  enable during the scan survives; a present store skips the scan.
- A3. Unit (seeding): a pinned key that is manually deferred and auto-latched is
  absent from `seededExclusions` at create and at cold resume; a policy-disabled
  key stays excluded; `setServerDeferred(server, true)` leaves a pinned key enabled
  in an active session.
- A4. Unit (route): pin without the human token is 403; unknown and ambiguous names
  are refused; pin then unpin round-trips the store; pinning enables the tool in
  the given session when deferred there, without adding pending tools.
- A5. Unit (hint): the continuation prompt lists at most 3 unpinned tools over the
  threshold, by count, in the format above; no candidates means no hint.
- A6. Unit (commands): both commands are registered and listed in the slash popup;
  the no-argument form shows pins and the top 10.

## Plan

1. Stats store, recording from `caco_enable_tools`, backfill. A1, A2.
2. Pin store, seeding at create and resume, routes. A3, A4.
3. Slash commands. A6.
4. Hint in `buildContinuationPrompt`. A5.
5. Docs: README slash command list, `docs/API.md` routes.

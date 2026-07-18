---
"@jmfederico/pi-web": patch
---

fix(ui): keep Pi sessions visibly busy across tool execution and reconnect

Previously, an active Pi session would silently drop to "Idle" while the agent was still running a long shell command from a bash tool call, after a tab reload, or after the websocket reconnected. The activity panel and the Stop button could both stop matching reality.

The session daemon now publishes an authoritative `SessionActivity` snapshot inside every `SessionStatus` (with priority-ordered state, monotonic sequence, started timestamp, and `abortable` flag). The chat activity dock renders that snapshot with `aria-live="polite"`, a `data-activity-state` hook, and an elapsed timer that appears after three seconds. The Stop button derives its enabled state from the same snapshot, so it can never lie.

Note: The wire-level schema adds optional fields (`SessionActivity.{state,startedAt,sequence,abortable,turnId,toolCallId,toolName,requestId}` and `SessionStatus.activity`); existing clients ignore the new fields and continue to work unchanged.

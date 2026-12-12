# 0018 Latch finished Agent turns

Date: 2026-07-22
Status: accepted

## Context

Exawatt exposes one shared Agent turn-state vocabulary across the tab strip,
Sessions, and the command switcher: working, finished, unseen, and new. The
local Claude Code and Codex integrations receive a raw PTY stream, not a
provider-owned structured turn lifecycle.

The first implementation equated recent PTY output with working. Three later
corrections filtered resize redraws, aligned main/renderer adoption, and fixed
BEL plus acknowledgement ordering. The visible oscillation still returned:
after a completed turn showed its green check, an idle TUI repaint, title
update, or terminal protocol reply emitted bytes and changed it back to the
teal working half-circle despite no new operator command.

Raw output is evidence that the terminal changed. It is not sufficient evidence
that a finished Agent turn restarted.

## Decision

- Electron main remains the owner of normalized local turn state.
- Before an Agent turn settles, non-resize output may establish working and the
  existing quiet or real-BEL boundary may finish it.
- Finished is latched for Agent Sessions. Later provider redraws, title output,
  and terminal protocol replies continue into scrollback and the visible
  terminal but cannot reopen working.
- A guaranteed-human marker travels atomically with terminal input. Electron
  main clears the latch before writing that input to the PTY, so a synchronous
  process echo cannot race ahead of the next-turn boundary. Startedness still
  emits only once; turn engagement may occur repeatedly.
- Shells do not have Agent turns and remain working/quiet by output activity.
- A future Agent Source that supplies structured turn events may replace this
  inference behind the source boundary without changing the UI contract.

## Consequences

- The green finished check is stable and explainable: it changes only when the
  operator gives that Agent more work.
- Passive output can no longer create false working status, false mid-turn close
  warnings, or cross-surface status churn.
- An Agent that truly resumes autonomously after Exawatt has latched finished
  remains visually finished until operator engagement or a future structured
  source event. This conservative false-negative is preferred to repeated
  false-positive working signals from indistinguishable PTY noise.
- The latch is runtime state. Relaunch still reconstructs live working truth
  from Electron main and durable Session startedness as before.

## Amendment (2026-08-04, BUG-001)

Scoped exception for a source with NO reported-turn channel at all (today:
Codex, OpenCode — `harness-registry.ts` wires no `eventChannel` for either).
For those sources, inference is the *only* signal that exists: there is no
hook-reported `ownTurn` to corroborate a settle, and no hook event to manage
the latch independently of the PTY stream the way Claude's
`noteHarnessTurnStart`/`noteHarnessTurnEnd` do. A settle produced by
byte-quiescence alone is a guess, not a fact, and this decision's original
"conservative false-negative is preferred" reasoning assumed the alternative
was permanent flicker — not a permanent, unrecoverable wrong answer for the
rest of a turn that is demonstrably still running (the literal BUG-001
symptom: a Codex tab showed the finished glyph while the agent kept working).

For a session with no reported-turn source, `onData` no longer honors the
`settled` latch against non-BEL bytes: real subsequent output reopens
`working` the same way it would before the session ever settled. The latch
still fully applies — unchanged — for any session with a reported-turn
source, which is Claude today and is a durable claim: `reportedTurn(id)`
becomes non-null on that session's first hook event and stays non-null for
the Session's life, so this exception structurally cannot reach a Claude
Session once hooks are live. The tradeoff is bounded and self-correcting: the
worst case is an occasional flicker back to `working` from repaint noise on a
truly-finished Codex tab, which goes quiet again within the same quiescence
window — strictly better than the stuck-wrong failure this amendment fixes.

The durable fix remains real Codex reported-turn integration (Codex's own
`notify` hook mechanism is real and already used elsewhere on this machine;
wiring it into Exawatt is new scope, not covered by this amendment) — this
amendment only changes what happens while that source has no signal at all.

## Amendment (2026-08-07, BUG-008)

The latch produced the mirror image of the failure it was written to prevent:
a Claude tab showed the green finished check for minutes while the Agent was
visibly streaming, correcting itself to the working spinner only when a
delegated child happened to spawn. Two corrections, both about the latch's
REACH rather than its purpose.

**A pause inside a reported-open turn is not a turn boundary.** The sweep's
working→quiet transition latched `settled` on any three-second gap in output,
including gaps the harness had already explained — a slow first token on a
large context, a long silent tool call. Latching there is what made the rest
of the damage possible: the latch's whole justification is that a FINISHED
turn must stay finished, and the harness was still reporting this one open.
The sweep now latches only when nothing reports the turn open
(`reportedTurnOpen`), which is the same condition every other inference guard
in the monitor already defers to.

**The quiescence clock is not part of the latch.** `onData` returned before
recording `lastDataAt`, so a latched Session's "time since it last spoke"
froze at the moment it latched, no matter how much output followed. That fed
`reclaimStaleReportedTurn` (2026-08-04, ENG-023 D4) a Session that looked
silent for the whole turn: twelve seconds after the pause, the reclaim
declared the reported-open turn stale, applied a `turn-end`, and the light
went green mid-stream. Recording when a Session last emitted bytes is
bookkeeping about the stream, not a claim about what the bytes mean, so it now
happens for every chunk; the latch still suppresses exactly what it always
suppressed — `working` and the burst that raises an inferred turn-end.

Nothing about the original decision's tradeoff changes: passive redraws after
a genuinely finished turn still cannot reopen `working`, and guaranteed-human
engagement (or a reported turn start) is still what opens the next turn. What
changes is that the latch can no longer close over a turn that is running, and
inference can no longer mistake a muted Session for a silent one. The
stale-report reclaim keeps working as designed, because it now measures real
byte silence: an aborted turn — still the case it exists for — goes quiet for
real and is reclaimed on schedule.

## Amendment (2026-09-16, BUG-081)

The 2026-08-04 amendment kept the reported-source arm (Claude today) fully
latched on the reasoning that a source with its own reported-turn channel has
hook-reported truth to corroborate a settle, so nothing on that arm needed to
self-correct. That was right about the latch and wrong about one of the
reported facts: a delegated child. `SubagentStart` put a child in the reported
record and only `SubagentStop` or process exit could take it out, and the
2026-08-02 D4 review had made children trusted indefinitely on the grounds
that "a running child ends with an event the harness guarantees". Measured on
Claude Code 2.1.270 (2026-09-13): an interrupted turn emits no boundary at all,
`SubagentStop` fires for internal helper agents that never reported a start,
and the loopback hook fails open after 2 s, so a stop that never arrives is an
ordinary event. The reported fact then had no end and no expiry, and a tab
that looked finished spun with two child dots for the life of the Session, the
inverse of BUG-001 on the arm this decision had exempted.

Nothing about the latch changes. What changes is that a reported fact on the
reported-source arm now carries coverage and expires when it lapses (ENG-023
D7). Coverage is the harness's own census, which every `Stop` and
`SubagentStop` carries as `background_tasks` and which the adapter applies on
every boundary, and, between boundaries, the parent PTY itself: a parent with
a live child renders its task footer every second (87 B/s at the quietest
second measured, mid-turn and idle at the prompt alike, through an interrupt)
while an idle prompt with none is byte-silent. Silence past the existing
stale bound (3 x quietMs) with no operator gate open therefore withdraws the
reported children, never completes them, on the same instant a bare
`generating` is reclaimed, and the parent's already-reported `Stop` then
delivers the result it had withheld. The operator gate remains exempt: its
release is guaranteed and turn boundaries backstop a lost one. The byte
quiescence thresholds and the no-children reclaim are untouched, and the
no-report arm's 2026-08-04 behavior is untouched.

The tradeoff is the same one this decision has always weighed, and it is
measured rather than assumed: the worse error is calling a working team
finished, so the census expires only on evidence the harness has stopped
rendering anything, never on elapsed time since the report. Should a future
harness render a running team silently, the failure is bounded to the stale
bound and self-corrects when a child's return reopens the turn, and the
`delegation.census-expired` line in `logs/main.jsonl` names the children and
the silence that expired them so the next report is a file read.

**Amended 2026-10-05 (BUG-258).** The future harness arrived: on Claude Code
2.1.289 a background subagent renders nothing in its parent's PTY, and every
one of the 154 census expiries the line above recorded between 2026-09-23 and
2026-10-05 had withdrawn a child whose own transcript shows it still running,
after silences of 12 s to 17 min. The failure was not bounded to the stale
bound either: each expiry painted a green result over a working team until the
harness's next boundary census re-listed the children, and the operator read
the return of the dots as a spinner that would not land. Silence is therefore
not evidence about a reported child. The census now expires only by the
source: the harness's next boundary census, or process exit. Inference still
reclaims the parent's own abandoned `generating` turn on the same silence (the
2026-08-02 D4 arm, unchanged) and leaves the children standing; the result
follows when the source retires the last of them. The evidence line is
`delegation.turn-reclaimed`, naming the reclaimed turn, the children left
standing and the silence that closed it.

**Amended 2026-12-12 (BUG-358).** A child can finish without either stop hook
arriving. When the parent is available and quiet, check Claude Code's own
subagent records. Require a finish mark at least as new as the matching final
assistant turn, which must postdate the child's start. A missing, stale,
ambiguous or unreadable record leaves the result withheld. A later sweep
checks again. A confirmed completion follows the ordinary child-end path.
Silence still has no authority to end a child.

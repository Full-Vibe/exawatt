# 0045 Feedback attempts preserve delivery truth

Date: 2026-10-02
Status: adopted; F7 accepted, verified, integrated, production-deployed and dogfood-installed 2026-10-04; final new-build submission unverified

**A feedback success means the report and every requested attachment were
saved; a retry belongs to the same immutable attempt.**

**2026-10-04 amendment:** F6 artifacts were integrated/deployed/installed, but
that did not prove authenticated production delivery. Incident 0032 identifies
the missing fingerprint INSERT grant. F7 supersedes close-on-send presentation;
immutable attempts, exact-hash reconciliation and certainty remain binding.

## Context

Operator requests ask for a shared sending-to-terminal language, consistent
notices and discoverable image paste.
Before F6, quick capture disappeared during delivery, ignored `attachmentStored`,
created a new idempotency key for each send and could clear a newer draft when
an older request finished. The hosted route could accept text while image
storage failed and skipped image recovery on duplicate requests.
Adding images and polished confirmation without addressing those contracts
would amplify misleading success and duplicate reports.

## Decision

- One composer serves the keyboard, palette and Help-menu entry points. The
  operator's execution review supersedes the original quick/full split: there
  is one running-session draft, one evidence policy and one visible send path.
  Entry commands may select the initial kind of a new draft; reopening keeps
  the existing draft's kind, evidence and captured context.
- Freeze one attempt's message, kind, context, build facts, diagnostics, image
  and idempotency key when sending. Retry reuses it. Editing creates a new
  attempt; repeated activation while pending does not create a second one.
  Draft identity owns mutation, so a late completion cannot clear or replace
  another draft.
- Replace invisible optimistic dismissal with a visible compact operation
  receipt: sending, sent, partial delivery or failure. Receipt state changes
  are immediate; only the pending spinner moves. Restore focus once so
  the user can continue working. No artificial loading duration, claimed
  percentage or success before a validated service receipt.
- A text-only report succeeds when its row is accepted. An attempt with an
  image succeeds only when the receipt confirms that image. Text saved with
  image missing is a recoverable partial result; retain the evidence and offer
  same-attempt retry or explicit completion without the image. Explicit
  completion accepts the confirmed report and stops image recovery; it neither
  removes a stored image nor proves that an earlier unconfirmed retry cannot
  still save it. The receipt confirms saved feedback while retaining image
  delivery uncertainty. A lost response
  is an unknown outcome, not proof that nothing was saved. Retry permission
  and outcome certainty are independent: honor a service problem's explicit
  `retryable` flag, keep transport/protocol uncertainty unconfirmed, and retain
  that earlier uncertainty if a later same-key retry is refused. Only a
  validated saved-report receipt resolves whether an earlier write exists.
  Reopening or typing into a draft whose earlier delivery is saved/unconfirmed
  shows the duplicate-report warning; an unchanged nonretryable attempt cannot
  be sent again.
- Reconcile report and attachment idempotency server-side. Duplicate responses
  describe actual saved evidence, missing evidence can finish on retry,
  concurrent retries converge, and a changed payload cannot reuse the key to
  alter the accepted report. Implement with owned private-storage paths and
  narrowly scoped database constraints as required; do not relax account or
  triage-column authority. Preserve existing rows and V1 wire compatibility.
- Share presentation across feedback receipts, hints and update notices while
  keeping their domain behavior. A hint may expire; an actionable update
  retains its restart/dismiss contract; a feedback failure retains recovery.
  This primitive is not a new Agent attention or notification model.
- Keep the first increment to one image and explicit foreground retries. No
  durable outbox, automatic network retry, anonymous send or submitter status
  service. The current authenticated intake and compatible-service boundary
  remain the authority.
- Preserve drafts on dismissal/failure while running; restart persistence is
  deferred. The app-wide review and paired palette/feedback study informed
  shared foundations. The operator authorizes adoption with the simplified
  receipt treatment; no further gallery approval is pending, and the study is
  retired. The compact receipt stays near the composer initially; moving it
  into a shared notice area remains a potential enhancement.

- Controls state their real keyboard behavior locally. Return sends only from
  the feedback text field; Shift Return inserts a line; focused buttons retain
  native activation; IME composition never sends. The selected enabled palette
  row carries a Return icon without replacing its registered shortcut. Image
  removal uses the preview's close icon; there is no separate Replace button.
  The attachment control, paste and drop use the same validated image path.
- Keep motion at the component boundary it explains. Shared `DialogContent`
  uses Radix-observed named CSS presence (240ms enter, 160ms exit) and a typed
  `motion: auto | none` choice; screenshot capture uses immediate `none` so the
  overlay is gone before capture. Reduced motion disables that presentation.
  Receipt pending/success/partial/error states render immediately, with only a
  reduced-motion-aware pending spinner. The operator rejected both the original
  snapshot flight and the later receipt fade/background resize: remove those
  mechanisms rather than preserve another animation subsystem. No cloned state
  visuals, receipt body fades, resizing plate or operation-motion owner remains.
  Cmd+K adopts comfortable shared overlay spacing, its keyboard footer and the
  selected enabled row's Return cue through cmdk/Radix's existing ownership.
- A shared notice lane owns placement/order for update, hint and chord notices;
  callers retain their domain lifetime and actions. Feedback receipts remain
  near the composer initially. Placement ownership does not imply a shared
  persistence policy or a new notification engine.
- Each foreground feedback service call has a 30-second client deadline. Timeout
  preserves an unknown outcome and the frozen key for explicit retry; it does
  not prove rollback. No automatic retry is introduced. The deadline is owned
  by the shared hosted-call door since 2026-12-09 (amendment below).

## F7 presentation and delivery amendment (2026-10-04)

- Keep one dialog mounted across editing, pending and terminal results. Preserve
  text/evidence and render progress/recovery in place. Sending does not restore
  background focus; explicit dismissal does. The user can close while pending,
  retain the frozen attempt and reopen without losing its state.
  **Amended 2026-10-05 (BUG-279):** a confirmed send is the one terminal result
  that dismisses itself, one second after its acknowledgement, restoring focus
  like any dismissal. A send confirmed while closed is finished, so reopening
  starts the next report. Failure and partial results still stay for recovery.
- Shared Dialog owns truthful modal focus and release on logical dismissal;
  nonblocking notices cannot retain a focus trap or inert background. A native
  Button/action model derives labels, keyboard cues, accessibility and dispatch
  from the same enabled action; pending/disabled controls do not promise sends.
- Preserve the independent saved-report/image facts and retry permission versus
  outcome certainty. Plain user copy expresses those facts without technical
  keys. Explicit refusal does not erase an earlier unknown write; Finish without
  image stops recovery but cannot prove an earlier retry stored no image.
- Accept one PNG/JPEG/WebP image of at most 3 MiB decoded. The full serialized
  UTF-8 request must fit 4,500,000 bytes, including base64 and diagnostics. Check
  the actual wire body before dispatch and server-side, not only file size.
  Oversize input preserves the valid draft. A 5 MiB file expands beyond the
  hosted function's 4.5 MB request boundary. Direct/presigned upload is future
  work, not a bypass introduced by recovery.
- Repair the exact column grant while keeping identity/triage columns and RLS
  protected. Effective authenticated permission read-back plus an authorized
  saved receipt/row and same-key retry prove production delivery; READY,
  installed SHA, unauthenticated 401 and CORS 204 prove different contracts.
- F7 / BUG-272 owns executable scope and evidence. The operator accepted the
  compact retained-dialog refinement with trailing shortcuts, no redundant
  heading and hover/focus purpose help. Its gallery review is complete; future
  materially changed shared visuals still require a new design-system review.
- The operator rejected F7's first gallery as bulky. Retained continuity means
  the same report and modal, not a large receipt panel or permanently reserved
  explanation space. The compact refinement shares action/focus/material rules
  with Cmd+K while using its own writing density. A visible image is attached,
  with one remove action; optional app details use a conventional checkbox and
  disclosure. Gallery test controls remain outside the specimen. Visual
  review retains the compact height motion with trailing hints, no redundant
  heading and optional purpose help; retry/certainty ownership does not change.

## Alternatives and consequences

| Alternative | Disposition / reason |
| --- | --- |
| Close immediately and animate only the final toast | Rejected: does not show the real sending/partial state and leaves draft races intact. |
| Treat every 2xx as complete success | Rejected: the existing receipt explicitly distinguishes image storage. |
| Generate a new key on retry | Rejected: an accepted request with a lost response can become a second report. |
| Add multiple images, persistent outbox and background retries now | Deferred: each widens the wire, retention or auth lifecycle contract beyond the current operator requests. |
| Force update notices into expiring toast behavior | Rejected: actionable update truth must survive a shared visual treatment. |

Server receipt/reconciliation semantics land before the new client retry path.
The operator explicitly authorizes adoption with receipt animation removed.
The implementation contains a renderer-lifetime draft/attempt store, typed
immediate receipts, shared Dialog presence/overlay presentation and a notice
placement owner. Server fingerprint reconciliation is integrated in `902ed1b5`
and its production deployment is READY; the migration has been applied/read
back. The simplified UI is verified and integrated in
`9d6b0d46da562d59de52f5cdff685d6ecaec3ae3`; the normal landing checks and declared
surface gates passed. The gallery study is retired. Combined UI deployment is READY;
actual dogfood installation is confirmed by update-state read-back of the exact
client SHA, not inferred from a queued worker. Shared review evidence lives in
[ENG-036's project doc](../projects/design-system-of-record.md#2026-10-02--app-wide-review-shapes-paired-flows-and-shared-foundations).
ENG-025 F7 now owns reporting recovery and acceptance through the roadmap's
project reference. The above Oct2 deployment/install evidence does not establish
authenticated delivery; incident 0032 and F7 record its correction.

## F7 source adoption (2026-10-04)

**The accepted compact workflow is integrated.** Ticket 567 integrated
`7254223b1028027e0443bc989331ab4943623c16` and published its public projection.
The normal landing checks and declared navigation-spine, Electron context-labels,
workspace-chrome and launcher gates passed; 3,058 affected tests in 233 files
passed (nine existing skips), and R3F scored 100/100. Source verification is distinct from artifact read-back. Production deployment `dpl_7B9oo2mwBceXvc7mQvGhYDcGdtsJ` is READY
at `https://exawatt-8i738sbsb-fullvibe.vercel.app`, with `exawatt.ai` and
`www.exawatt.ai` aliases serving the exact source SHA. Physical installation of exact SHA `7254223b1028027e0443bc989331ab4943623c16`
is confirmed at `2026-10-04T21:59:53.915Z` in `/Applications/Exawatt.app`,
with stable Team `5G5A77XLHZ`. Packaged smoke passed PTY, renderer/menu/preload/
diagnostics, updater and persisted origin/storage across relaunch. The final
new-build live probe stopped before feedback: an ordinary password sign-in POST
hung for 30 seconds and the QA user's `last_sign_in_at` remained unset. No
response, page error or held navigator lock explained it; QA cleanup was
verified. Auth sources are unchanged from `9d6b0d46`. This is a separate auth/
network diagnosis, not evidence that feedback delivery failed or passed on the
new build. Prior real `9d6b0d46` POST 201, matching row and private-image proof
remain valid. The `7254223b` installed submission is explicitly unverified. The
[central F7 delivery evidence](../projects/feedback-reinflation.md#2026-10-04--f7-delivery-verified)
owns exact artifact/read-back facts; immutable attempts and certainty are unchanged.

## Lost responses and the delivery record (2026-12-09, BUG-356)

The operator filed a bug report from the composer, read "Couldn't confirm your
feedback was sent", and nothing anywhere recorded why. Three things changed;
the attempt model, the frozen key, the certainty rules and "no automatic
retry, no durable outbox" above are unchanged.

- **A response lost while its body is read is an unknown outcome.** The
  deadline or a dropped connection could fire after the status line arrived
  and before the body did, and that was reported as a protocol error: not
  retryable, for a request the service may already have saved. Reading the
  body is now separate from decoding it. Only an answer that arrived whole and
  does not conform is a protocol error. A lost body is
  `CompatibleServiceUnansweredError` (stage `reading`), retryable with the
  same key, exactly like a timeout before headers.
- **Every hosted call has the deadline, in one place.** `callService` in
  `packages/core/src/distribution/service-clients.ts` owns a default 30 s
  deadline and `classifyCompatibleServiceFailure` is the one classification:
  timeout, aborted, transport, response-lost, protocol, problem. The feedback
  deadline stays 30 s; the server side must answer sooner than that for its
  refusals to be read as refusals.
- **A send that does not simply end `sent` leaves a record.** The renderer
  hands main a `FeedbackDeliveryRecord` over `feedback:record-delivery`, and
  main writes `feedback.send-failed`, `feedback.send-partial`,
  `feedback.sent-after-retry` or `feedback.sent-without-image` to
  `logs/main.jsonl`: stage, failure class, HTTP status, problem code,
  duration, attempt id, which send of the attempt it was, the client deadline
  and `navigator.onLine`. The renderer and main derive diagnostic names and
  messages from the classification. Raw exceptions, service text, images,
  tokens and endpoints stay out of the record. Main emits only declared fields. A
  first-try success is not recorded. The record never decides a send's
  outcome.

What the composer says follows the same classification. The title of an
unconfirmed send is unchanged, because whether the report was saved is still
unknown; the description adds the one fact that changes what the user does
next (offline, no answer, unreachable, service problem, sign-in expired).

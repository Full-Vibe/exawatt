# Exawatt Architecture

Exawatt is a command interface for managing agent fleets across local, hosted, and third-party harnesses.

The architecture is source-agnostic: OpenClaw on local, customer-hosted, or
Exawatt-hosted infrastructure; Codex; Claude Code; custom harnesses; and Demo
Harnesses all sit behind explicit Agent Source / Harness boundaries. Placement
is a configured-source fact, not a separate kind of Agent.

## Layers

### UI Layer

User-facing surfaces:

- Electron desktop app
- Next.js web app
- `/workspace` (Agent and Team altitudes)
- `/fleet/spatial` (Fleet altitude)
- `/architecture` public architecture map
- future public `/docs` guides

The UI layer supports multiple modular regimes over the same command model:

- DOM operations UI for dense text, forms, chat, and accessibility-critical controls
- Electron Agent altitude and DOM Team overview for direct xterm control and
  multi-session orientation
- Fleet Operations Board for stable Project-grouped fleet observability,
  semantic zoom, anchored Agent selection, attention scheduling, and visible
  Session handoff; R3F renders top-down and shallow fixed-angle projections over
  one source-agnostic board model
- future packaged or Electron-hosted UI variants

The ENG-004 V4.1 P1 tile renderer lives in `src/components/tiles/` and has
no homepage data dependency. Owners supply stable string identities, planar
positions, status, an injected mark registry, neutral frame state (presence,
highlights, focus and selection), and the `sphere` or `plane` surface. Instance
storage grows with spare capacity and preserves surviving identities through
reordering. The homepage adapter retains scroll staging, globe, camera and
Project label/border ownership. Fleet v2 reuses the tile layer in native XZ
perspective. `board-lattice-model` maps immutable source layout into one shared
presentation layout for bodies, floor, lineage, DOM targets, keyboard/band
selection and minimap; `board-lattice-camera` implements the common command
handle with perspective framing and high/low/overhead choices. DOM interaction
feeds the shared hover/press store and material audio for parents and children.
v1 keeps its original XY camera and remains the default. Motion cadence remains owned by the mounting surface;
transmission can be removed for overview and low-power rendering. The accepted adoption changes no design-system type or color rung.

The privileged desktop renderer is local application code packaged in the same
versioned Electron artifact as main/preload (decision `0008`). It must not load
the hosted Exawatt site as its primary renderer or expose PTY preload methods to
remote content. The hosted interface may share source and normalized UI models,
but it is a separate delivery and privilege boundary.

Desktop startup can resume after a failure (BUG-365). The launch window
and native menu offer retry. Each attempt joins pending setup work, reuses
completed steps and retries failed ones. Update checks and the installed
build watch start before the first workspace navigation. A health watch
checks the renderer server on wake, a failed load or a stalled navigation.
It can replace a wedged server on its original port and offers recovery in
the launch window when automatic retries run out.

Desktop startup has two explicit phases. Electron creates the real main window
with a self-contained, CSP-restricted launch document as soon as Chromium is
ready; that document has no trusted IPC origin and reports only main-owned boot
milestones. The packaged Next renderer, PTY/session services, auth, updater, and
other command modules initialize behind it. A cached renderer server starts
the moment Electron is ready, alongside the launch frame; archive extraction on
a version cache miss waits until the launch frame exists so disk work cannot
delay visible acknowledgement. The same window then navigates to the trusted
loopback renderer. The server runs as an Electron utility process
(`utilityProcess.fork`, `electron/main/renderer-server.ts`), from the app's
helper bundle, so macOS lists one application rather than a second one named
`next-server` (BUG-310). Shutdown owns that process as part of the verified
lifecycle: it waits for the server to exit (Chromium ends one that ignores the
request after two seconds) before declaring cleanup complete. Chromium also
ends it with main however main ends (BUG-070), and an install keeps one loopback port,
so the renderer origin and everything Chromium stores per origin survive a
relaunch; a launch that finds the port taken serves one launch from another
(BUG-022). The reverse ending is supervised: a renderer server that dies while
main lives restarts on the port it was serving, keeping the origin, and a
renderer process that dies reloads itself, because Sessions, their PTYs and
their history all live in main (BUG-223, incident `0028`). This is a
presentation boundary, not a second application or alternate data source.

Electron main is a composition root (ENG-039 M1). `main.ts` is only the
entry: it settles the build identity and the profile, then asks for that
profile's single-instance lock (BUG-305), and only the holder evaluates
`composition-root.ts`; a second copy over the same profile brings the
running window forward and exits. Electron keys the lock by `userData`, so the
installed app, a development worktree and an eval's scratch profile run side
by side. `composition-root.ts` reads the launch environment and wires
single-owner modules together, each taking its process boundaries as
arguments so it is tested without Electron. The renderer
server and its port policy, deep links, the window, the menu's runtime state,
main's IPC channel tables, the shutdown sequence, and the command-surface
bootstrap are separate modules. IPC registration is data: module registrars
are rows in one ordered table and main's own channels are records keyed by
channel name, all registered through `handleTrusted`. Native dialogs have one
owner on each side: `native-dialogs.ts` is main's only caller of `dialog.*`,
lines up every dialog per window (holding the line while any sheet,
Chromium's own included, is up, and for a native call that has not settled
only while something is on screen or for a bounded hold). Waiting for a
turn and waiting for a macOS sheet to appear have separate deadlines. Other
platforms have no sheet events. A picker there has a ten-minute limit,
after which its caller can retry and a late selection is discarded. A macOS
sheet that never begins is `not-presented`. A message box the broker could
not show is `not-shown`. A question the operator is waiting on is asked
app-modal instead, and one main raises on its own is left for its caller to
retry (BUG-355). The renderer asks only through
`src/lib/native-dialog`, whose requests never reject, which takes and returns
focus, and which reports every failure in one notice.

The source tree's module boundaries are declared in `modules.json`
(ENG-039): 14 modules today (`core`, `ui-model`, the main-process `shell`,
`pty`, `harness-events`, `bus-transports`, `bus`, `roadmap` and
`consumption`, the renderer's `bridge`, `workspace`, `fleet` and `website`,
and the `delivery` system), each with its paths, entrypoints, the modules it may
import, its environment and its contract tests. The declared dependencies are
a DAG: `core` at the bottom; `shell` (the login shell and harness homes) under
every main-process module that starts a harness; `pty` over `harness-events`
and `bus-transports`; `bus` over `pty`; `workspace` over `bridge`; `fleet`
and `website` over `workspace`. `pnpm modules:check` holds every import to it, and the landing
checks a change inside a module with that module's own checks.

The main/renderer boundary is one typed contract, the **desktop bridge
contract** in `@exawatt/core/desktop-bridge` (ENG-039). It declares every
request, synchronous and push channel with the values that cross it, and the
`window.electron` object built from them; a compile-time check refuses any
channel value that could hold a function, because IPC carries only
structured-clonable values. Every side is derived from it: `handleTrusted`,
the channel tables and every push are typed per channel in main; preload's
object `satisfies` the contract's `DesktopBridge` (preload is sandboxed, so it
takes the contract as types only); the renderer declares `window.electron` as
that type and imports the wire shapes from the contract rather than copying
them; and tests install one double built from it
(`src/test-support/desktop-bridge-double.ts`), the only code lint lets write
`window.electron`. Main reads consequential renderer input through
`electron/main/ipc-arguments.ts`, one reader per channel returning the
contract's argument tuple, before a handler runs. The contract lives in core
because core is already the Electron-free module both processes import by
package name; it imports nothing outside core.

Preload's `invoke` owns request deadlines (BUG-362). The
`BRIDGE_CHANNEL_CLASS` table in `electron/main/preload.ts` assigns every
request a class at compile time. Reads and writes get 30 seconds, probes
60, process operations 90 and long operations 300. Operator prompts wait
for a person. A timer that fires far past its deadline after suspension
can restart the wait a bounded number of times. A missed deadline rejects
the call without waiting for main. `readBridgeTimeout` recognises the
error message across `contextBridge`. Main may still finish the work.

Preload reports missed deadlines to main as `bridge.unanswered`, with the
channel, deadline, report age and most recent handler start and settlement
ages. Channel activity can include concurrent requests. The renderer's
`callBridge` in `src/lib/bridge` returns `answered`, `failed` or
`unanswered`. It reports only failures as `bridge.failed`, with the call
label alone. Each event has a separate budget from renderer errors.
`usePendingAction` holds a control until its own call settles, including
across React effect replays.

Electron main also owns read-only host-power observations (`host-power.ts`):
revisioned AC/battery, screen-lock, and suspend/resume facts on the same typed
bridge. macOS startup/resume lock reads use a typed optional CoreGraphics
snapshot through the existing N-API boundary; Electron owns subsequent events.
The native boundary preserves typed session facts; one decoder interprets the
sparse lock flag only inside a validated logged-in console session.
Missing native capabilities remain unknown. Fleet separates demand-render
availability from ambient eligibility: known lock/suspend or page hiding parks
the canvas; unknown desktop state retains interaction but cannot authorize
continuous ambience. Battery reduces ambient cadence without lowering resolution
or freezing Working marks; weak hardware has its separate rendering budget.
One frame scheduler per demand canvas (`src/lib/frame-demand/`, 2026-10-21)
turns those facts into a frame policy (may it paint; at what ambient cadence)
and is the only caller of the canvas's `invalidate()`: board and hero layers
register demand (a transition held until it settles, a known deadline, Working
rotors held while Agents work, a one-off change) instead of asking for frames
from inside painted frames. It parks with `frameloop="never"` whenever nobody
can see the canvas and re-arms with one frame on every policy change, so a
claim made while parked resumes. The fleet story keeps its continuous loop and
reads only the same visibility, lock and sleep facts.
Demo and Live share this host boundary, while hosted browsers retain their
visibility/hardware fallback.
These observations never signal a Session or acquire a sleep assertion.
A separate `device-power.ts` controller owns one display-sleep-compatible
assertion under decision `0044`. It subscribes to the same host observer and
local Session/attention/delegation events, using the shared `sessionStatus`
selector. Device-local Settings select Never, AC only (default), or AC and
battery. Only working local processes with verified source opt-out evidence
qualify; unplug (under AC only), inactive/blocked work, suspend and shutdown
release the assertion. Lock does not alter Agent lifecycle or eligibility.

Source ownership is per process: `harness-power-control.ts` probes the resolved
macOS Codex 0.156.1 executable and recognized feature override in the launch
shell/cwd/environment as a candidate. `harness-power-launch.ts` then checks
resolution in the actual terminal shell: only the same plain executable
receives `--disable prevent_idle_sleep`. Terminal-dependent wrappers or PATH
changes keep the ordinary invocation. Records remain unknown until a
per-launch nonce acknowledgement confirms which branch ran; the bounded
stream filter removes that control message before scrollback and attention.
Every replacement probes and confirms again; unknown probes retain the ordinary
launch, Claude is uncontrolled, and shells do not qualify. This changes neither
user configuration nor daemon mode. Settings reports only Exawatt's assertion;
other apps and source-native settings can still prevent sleep. Native revisions
order reads and pushes; shared request lifetimes own component cleanup.

Fleet emergence cleanup belongs to the React lifecycle, outside the demand
frame loop. Finished departures unmount even if the final active frame was
skipped; callback refs detach exact mark instances, and body/mark scales sample
both endpoints. `eval:spatial:emergence` proves final retirement parks the real
board in normal/reduced motion, including a preference change during retirement,
and later arrivals and interactions still render
(BUG-228), under the unchanged design-system status/motion rungs.

The desktop artifact's **runtime payload is a declaration, not a copy**
(BUG-030). electron-builder ships `dist-electron/**/*` and excludes
`node_modules/**/*`, so the packed main process can require only what a
packaging step stages under `dist-electron/node_modules` first. That set is
declared in `scripts/lib/electron-runtime-deps.mjs` as the production dependency
closure of `RUNTIME_PACKAGES`, staged flat: a package's nested `node_modules` is
the workspace's install layout and never payload, and prebuilt native binaries
for a platform this build does not target are unreachable by construction. The
snapshot exists only during packaging — `electron:compile` discards it so no
development launch can resolve through a stale copy (incident `0012`) — and
`assertRuntimePayload` in `scripts/release-package.mjs` refuses an artifact whose
staged tree drifts from the declaration in either direction. Before it was
declared, the tree was a dereferencing copy of workspace directories and every
user downloaded the TypeScript compiler inside the code signature.

ENG-030 OS4 adds one versioned distribution boundary before Next and Electron
build. `@exawatt/core/distribution` strictly validates the input; absence means
the stable `Exawatt Community` identity and no Exawatt account, service,
analytics, protocol, branded icon, or update capability. The resolved canonical
JSON and SHA-256 digest feed Next explicitly, are mirrored beside Electron
build-info, and are passed after ambient env to the packaged loopback child.
Main refuses disagreement among its mirror, the renderer digest, and build-info.
Distribution artwork crosses the Next launch boundary as a prepared file path
and SHA-256 digest, never as binary bytes in an environment value. The static
icon route validates those bytes before materializing the response, preserving
the same contract-owned icon in dev and packaged builds without depending on
platform-specific process environment limits (BUG-123).
A resolved product identity is also the single owner of the bundle and
executable paths, launch/header/metadata name, native lifecycle name, protocol,
and the `appId`-derived state and cache namespaces. Community therefore
registers no OAuth callback scheme and can coexist with the official app rather
than replacing its bundle or state; a branded distributor receives only the
scheme its contract declares.
A separately hashed `desktop-public` renderer-composition manifest enumerates
the packaged payload so the public-tree-only desktop rule can be inspected at
the artifact boundary; the hosted web delivery composes a private route overlay.
That overlay is now the only place hosted implementations live (ENG-030 WP3).
`company/overlay-manifest.json` declares every file, `company/overlay/web/`
mirrors the repository path each takes in a composed tree, and
`scripts/lib/company-composition.mjs` composes `official-web` or
`official-desktop` as a strictly ADDITIVE function of the Gate A public tree at
a commit: an entry may only create a path the public tree lacks, and hosted-web
targets are structurally refused by the desktop profile. `pnpm build` composes
in place, so the deployed tree is the composed tree; a community contract
composes nothing and withdraws anything a previous official build applied. The
public tree keeps the typed request/response contracts and answers 404, and the
runtime census in `src/lib/distribution/community-runtime.test.ts` spans both
trees: an entrypoint must be declared on exactly one side, and nothing under
`src/` may import across the boundary.

The ENG-031 homepage copy contract is public and versioned: five stable scene
keys and the two homepage action labels. The official hosted page reads one
anon-readable `homepage_copy_current` snapshot through Next's data cache and
shares it with server metadata and the client story. Publish and restore expire
the cache. A failed refresh leaves the last good snapshot intact. With no
cached answer, a failed read logs the checked-in fallback as unavailable. The private company overlay owns
`/admin`, a separate homepage-editor allowlist, request-bound confirmed-user
checks, named variants, and service-role-only atomic publish/restore operations.
Only the singleton published document is public; variants and immutable
publication history remain server-side. Community and desktop compositions
include the read contract and baseline, but no editor or hosted store.

Agent Source WebSockets are separate from service origins and remain
available to community builds for operator-configured Gateways. A configured
Agent Source is an Electron-main capability: main reads the source-owned
config, keeps the Gateway secret, device key/token, SSH tunnel, endpoint
selection, authenticated WebSocket, capability truth, and command authority.
The renderer receives normalized projections plus one Agent-addressed
conversation seam; it never receives Gateway credentials, arbitrary Gateway
method access, or an admin capability. H2 places writes behind two locks: the
Gateway's observed `operator.write` grant and `ConnectedGatewaySession`'s exact
allowlist (`chat.send`, `chat.abort`, `sessions.steer`, and `tasks.cancel`). The
renderer exposes authority request/relinquish, bounded primary-conversation
history and follow, and Agent-addressed send. Pause/Resume, schedule or
configuration mutation, Gateway administration, and VPS lifecycle have no
path. Browser builds have no equivalent credential route and remain in Demo
Mode.

Renderer product-service callers consume only the corresponding versioned
`services.*` endpoint. Product feedback and operator-stat publication check
capability absence before creating an account client, reading auth, scheduling
or scanning, and fetching; community renders an explicit unavailable state
instead of misreporting the absent service as signed out or failed.

Every hosted call goes through one door, `callService` in
`packages/core/src/distribution/service-clients.ts`. It owns the client
deadline (30 s unless the caller passes another) and releases it on every
exit. A call ends in exactly one classified outcome
(`classifyCompatibleServiceFailure`): a deadline before headers, a caller's
abort, a transport failure, a response lost while its body was read, a
protocol error, or a service problem with its status and `retryable`. A lost
response is an unknown outcome and retryable; only an answer that arrived and
does not conform is a protocol error (BUG-356).
Hosted bearer routes share `runServiceRoute` for version and media checks,
bounded body reads, a request deadline, private responses and a content-free
outcome record. A refused credential returns 401. An unavailable account
service returns a retryable 503. Paid calls claim quota against database time
and refund failed provider calls through the service role. Feedback limits
count committed reports so retries can reconcile existing attachments.
Invites spend a slot and record the redemption in one transaction.

Official release and company dogfood are stricter consumers of the same
boundary: they refuse an absent or unbranded JSON contract before building,
resolve product/bundle paths through `scripts/lib/packaged-app.mjs`, and assert
the packaged distribution digest plus the contract's required update feed.
The release workflow reads the JSON only from private secret custody and
packages with the contract-projected builder config; the public/manual dogfood
tooling remains distribution-generic.

Account transport is an explicit nullable adapter at every renderer and server
call site. When `account` is absent, auth surfaces report that the capability is
not configured instead of treating Community as a failed sign-out, and no auth
client is constructed. Product state does not inherit the account database as
its public contract: the Project registry exposes a source-neutral DTO and
persists to the distribution's state namespace locally in Community, while a
configured account temporarily preserves the hosted adapter until the private
service relocation. Keyboard shortcut overrides follow the same boundary:
account-backed builds retain sync, and Community stores the validated override
set in its isolated browser namespace. Local Agent Sources and Demo Mode do not
depend on either capability. Browser admin affordances consume a versioned,
server-derived capability DTO containing only the decision and display data
they need; operator identities, allowlists, table names, and database types stay
behind the private service boundary and never enter `NEXT_PUBLIC_*` state.

ENG-032's appearance boundary is **implemented** (decision `0026`). T0–T5.4
provide strict versioned Classic/Air/Night definitions, a deterministic
validator/generator, one pure resolver, device-local Electron/web preference
adapters, production Settings, account-menu, and command-palette selection, first-paint/native
bootstrap, and complete DOM, xterm, R3F, and Electron projections. Generated
foundation, action, HUD, readiness, typography, material, status, and terminal
roles project through app chrome, Settings, feedback, shared overlays,
Workspace, Roadmap, status glyphs, live/retained terminals, Usage/Consumption,
and the Fleet Operations Board's canvas, grid, zones, units,
D40/Consumption marks, selection, labels, lights, bloom, and DOM overlays.
Existing terminals and Fleet scenes update in place without remounting, touching
PTY/data state, or resetting camera, filters, and selection. Material filters
and authored opaque fallbacks swap through generated roles; renderer capability
never changes theme truth.

Fleet presentation is a separate device-local record, never a theme:
`ExawattSettings.presentation = { schemaVersion: 1, fleetView?: 'v1' | 'v2', fleetMaterial?: FleetMaterial }`
(decision `0050`, ENG-004 V4.1 P2). A total core parser reads unsupported
versions as absent without quarantining unrelated settings. Only explicit
choices persist; absent resolves to v1 at runtime. `PresentationProvider`
uses main-process settings and broadcasts on desktop, and
`exawatt.presentation.v1` plus storage events on the web, independent of
Demo/Live. After P4 parity, P5 offers v1 and v2 (Preview) in every build.
The shared canvas registry selects the actual renderer. Material resets
independently and defaults to Gummy; the pure catalog also includes Matte,
Glazed, Acrylic and Anodized. Stored development choices remain valid.
Mutations cross this boundary as validated single-field set/reset intents,
not renderer-merged snapshots. Main applies each intent synchronously to current
settings. Web storage keeps independent field entries with read-only V1 legacy
fallback; reset tombstones prevent an old override from returning. Subscribers
read assembled current snapshots. Different-field updates cannot replace each
other, and no generic settings transaction framework is required.

Electron settings are authoritative on desktop; a validated local mirror exists
only to select generated CSS before hydration, then reconciles immediately.
BrowserWindow, the CSP launch document, native theme source, and the hydrated
root consume one generated/validated state path. Fresh missing state follows
the OS with Auto Air/Night; Manual pins Classic, Air, or Night while remembering
the Auto pair. Invalid state and the one-launch `--safe-theme` path recover
through Classic without mutating valid stored preferences. Settings, the avatar
menu, and **Change theme…** are three faces over that one device-local preference, and no
renderer merges theme state independently. The temporary theme workbench
retired after production rollout. The bounded Electron native-material spike
closed renderer-only:
an opaque operational renderer hid macOS vibrancy completely, and Exawatt will
not trade startup continuity and cross-platform fallback for a
transparent-window workaround.
Manual Enhanced contrast and Reduce transparency overrides are retired; legacy
V1 values normalize to OS-managed behavior while contrast, forced-color,
inversion, and reduced-transparency signals still apply automatically. The
contract keeps action, status, Project identity, Agent Source identity,
Consumption, and readiness channels distinct and accepts no executable
CSS/JavaScript or remote assets.
Demo and Live data remain irrelevant to appearance selection.
Local preview and commit intent publish immediately. Validated preference or
OS/native events arriving from another tab or renderer settle for 250 ms and
publish only their final distinct snapshot. Web storage subscribers do not
rewrite their already-persisted input; Electron mirrors the final settled
settings result for the next first paint without writing back to its settings
source. This consistency boundary sits before the pure resolver, so a
concurrent transport cannot drive DOM, xterm, R3F, or native projection through
intermediate appearances. Incident `0005` records the two-context reproduction.
Client-navigation continuity is part of that projection boundary, not a second
theme owner. Fixed-dark public exhibition surfaces own a complete presentation
boundary: route-stable opaque chrome, a same-ground pending frame, one fixed
interface family, and fixed type scale. App theme canvases never become
decorative full-viewport transition paint, and app font/scale changes never
reflow those public surfaces. Incidents `0003` and `0004` record the paint and
typography failures that established this invariant.

The Electron shell presents Agent → Team → Fleet (decision `0023`) as one
command-altitude navigation continuum. That shared navigation does not
merge renderer ownership: xterm/DOM and R3F keep separate runtime boundaries and
meet through normalized session/fleet state. UI regimes may render and compose
controls, but they should not translate harness payloads, own provider-specific
state, or bypass typed command boundaries.

`CommandNavigationProvider` is the shell-level route and transition boundary for
cross-regime DOM ↔ WebGL movement. Header clicks, registry shortcuts,
native menu commands, palette navigation, workspace gestures, and Agent handoff
delegate route completion to it. The provider begins navigation immediately and
owns only a finite transform/opacity overlay with reduced-motion parity; it does
not own PTY lifetime, workspace selection, Fleet-board semantics, or camera state.
The surface manifest owns destination identity, canonical hrefs, route
presentation, and command-palette eligibility as independent fields. Its app
subset drives app chrome and go-chords; public destinations such as Leaderboard
can therefore remain public website routes while joining the Electron palette.
The shortcut registry owns effective keys, the Fleet board owns URL filters
plus session-local camera return, and the workspace owns terminal/Team focus.
Escape has one owner, the back-out ladder (`src/lib/shortcuts/back-out.ts`,
BUG-302): surfaces register a rung (overlay, field, panel, dock, grid,
altitude) and one window listener resolves the key from wherever focus is,
falling through a rung with nothing left, so no focus position leaves Escape
dead. Radix dialogs and menus answer first; a dialog asks the rungs inside it
before it closes; a Session's terminal keeps Escape for its program. The same
module remembers and restores focus, caret and selection when a layer closes
or steps aside.
Window key listeners read the state committed when the key arrives: their
handlers are Effect Events (`useEffectEvent`) and they subscribe once, so a
re-render neither leaves a handler from an older render live nor moves a
layer in the keydown order its `defaultPrevented` checks rely on. A verb that
depends on an address a transition has not rendered yet asks that address's
owner: the Fleet board's is `useBoardRoute`, which owns every relative verb
(ascend, select, toggle the projection) and answers each from the latest
address asked for. Only a move and a URL arriving from outside write that
address; a committed render and the router landing the board's own older
writes do not (BUG-323). A held transition holds a whole snapshot: the
Project ribbon's pointer-close hold paints the row as it stood, positions,
widths and order together, until it releases or a drag starts (BUG-318).
`react-hooks/refs` is on: a ref is read and written only in handlers and
effects, information from earlier renders is state adjusted during render,
and listeners that need the latest props are Effect Events (BUG-338).

### Render-path performance contract

Decision `0038` keeps Electron and makes the existing renderer split an
explicit performance boundary. React owns discrete semantic state — route,
selection, visibility, focus intent, command availability, and accessible
structure — while continuous pixels stay with the renderer built for them:
Chromium's compositor for DOM transform/opacity motion, xterm's renderer (WebGL
with its canvas fallback) for terminal cells, and R3F for Fleet geometry and
camera interpolation. Pure typed selectors derive layout and view models outside
those renderers.

This is GPU-aware architecture, not a plan to move every surface into WebGL.
DOM remains the owner of dense text and accessibility; xterm panes preserve PTY
presentation; Fleet retains demand rendering, instancing, bounded DPR, and its
measured label/population budgets. Per-frame R3F and projected-DOM work mutates
stable refs/buffers and publishes React state only when a semantic boundary
changes. DOM motion prefers transform/opacity after measurement, without blanket
layer promotion or containment.

Terminal presentation attaches on first visibility, not simply because an open
Session appears in the workspace tree. Once attached, the same terminal renderer
survives hidden-tab and split changes for that process incarnation. Main owns
PTY execution and retained output throughout; the renderer attaches through the
existing cursor-based replay boundary. This keeps Fleet-to-Agent return work
proportional to visible panes without losing hidden Session output or changing
source observation. Fleet density changes use R3F's `setDpr` owner with a
rearmed display-resolution observer; they do not remount the canvas or bypass
host-power limits. Gallery scene labels use DOM projection under unchanged CSP,
with pointer pass-through and the same parent geometry/motion; they no longer
start Troika blob workers for text.

ENG-004 V4.1 mounts Fleet presentations through one lazy registry in
`operations-board-views.tsx`. `SpatialFleetClient` reads the presentation
preference once; `OperationsBoardSurface` selects the registered canvas and
uses its declared projection capabilities. The registry supplies stable loaders;
the mounted surface owns each lazy attempt and creates a fresh identity on an
explicit retry, preserving camera and selection above the failure boundary.
The renderer owns neither the
preference nor layout, selection, status truth or routes. The v2 adapter maps
existing pieces and population into the shared homepage tile core, with the
board's camera, transition/emergence, DOM controls, status marks and delegation
owners. `ExawattAgent.sourceAdapterId` preserves source-authored mark identity
through local, Demo, remote and legacy projections; unknown sources remain
unbranded. There is no Demo-only UI branch. Gummy is the default material;
Matte, Glazed, Acrylic and Anodized share one pure catalog with Settings.
Fleet-level individual hit targets and Project label sizing have shared board
owners, independent of decorative body meshes. A shared depth policy treats v2
D40 marks as semantic annotations over materials in the existing instanced
scene; v1 retains world-depth marks. No extra render loop or tile-pose coupling
is introduced.

Settings discovers feature modules through a small grouped section registry
and stable links/search metadata. Each module retains its own persistence
contract; the registry is navigation, not a general-purpose form engine.
Presentation stores only explicit view/material choices with independent reset
and total parsing. v1 remains the default view.

Performance work starts from an operator-visible gesture and an attributed
trace, changes the narrowest proven owner, and reruns the same behavior and
timing evidence on the exact tree. The cross-surface Electron evaluator planned
by ENG-016 D55 is optional: it serves baseline, diagnosis, before/after proof,
and targeted regression investigation rather than the default landing checks.
React-provider rewrites, generic memoization, persistent `will-change`, hidden
route mounts, or prewarming are not architectural defaults.

Prewarming is considered only when a repeated cold-path trace proves preparation
is the critical delay and the prepared work is pure or idempotent,
version-keyed, bounded, cancellable, discardable, and unable to subscribe,
navigate, focus, spawn, command a source, or publish stale UI. Absence or failure
must preserve the same ordinary cold path and the existing fail-to-cut
transition behavior. Electron replacement remains a future decision only if
representative critical interactions still miss ratified budgets after their
narrow proven owners are addressed and Chromium/Electron itself is the
irreducible cause.

Contextual workspace verbs add one deliberately small cross-process projection.
The renderer derives command availability from restored Project, Session,
split, recovery-ledger, and visible attention state. That snapshot gates the
workspace key layer and passive hints, supplies disabled reasons to the command
palette, and sends validated booleans through preload so Electron main can
enable the same native Session-menu items. The projection never owns or mutates
the underlying state; each command still validates its target in the workspace
or Electron-main lifecycle authority. The application-global native menu scopes
workspace-local rename, split and close to their owning surface. Attention
availability comes from the active Agent/Team or Fleet owner; Fleet selects and
follows a visible target, then Enter uses the existing exact Session handoff.
Route-safe Project opening, shell launch and closed-Session recovery retain
explicit navigation paths. Decisions `0020` and `0046` keep visible-target
eligibility while ordering hard blockers, working questions and nonblocking
unread review work through one pure queue/pass contract. Electron invalidates the projection when document loading
starts, on main-frame navigation, and at renderer-process-loss boundaries;
restored renderer state must republish before native contextual commands become
available again.

Session attention is separate from execution truth and process lifecycle.
Electron main owns source-scoped request, result and operator-reminder records;
compatibility attention fields are derived projections, not competing state.
Inspection changes read receipts without resolving a request. A completed
result survives behind an open question, and one producer cannot resolve
another producer's records. Shared pure helpers supply queue priority, visible
reason and unread presentation. A source transition can alert once; focus,
restore and explicit Mark unread cannot replay that alert. Demo keeps the same
record/command contract behind its own transport rather than component-local
read overrides. See decision `0046` for the accepted inspection and queue rules.

Roadmap attention enters that owner through content-addressed read provenance
and exact Session coverage. Renderer observations carry coverage, not authority
over a Session's roadmap assignment. Main joins the latest successfully read
document to current Session evidence using the shared core parser/projector;
explicit assignments persist on the existing Session metadata owner. Stale or failed observations cannot resolve a request. Partial coverage
reconciles only the exact covered Sessions; omitted Sessions remain untouched.
The source transition owns notification sound once; duplicate windows and
inspection never become independent alert producers.

Exact-Session restart hydration seeds durable attention before source observation
starts. It preserves matching per-request receipts while admitting genuinely
new requests. Saved execution badges never prove a process remains alive.
Formerly running Sessions restore paused with a separate explicit resume set;
already-paused Sessions are excluded from that default. Exawatt launch drafts
and layout persist, but provider-owned unsubmitted input and terminal viewport
anchors are not yet restored by this contract.

Saved source identity is a string independent of the runtime capability to
launch it. Total display metadata keeps an unsupported source's purpose, draft,
history and exact identity readable; the shared `isPtyHarness` admission guard
limits execution to supported sources. Reopening saved work restores the
stopped view without starting a replacement source. Known-version layout and
closed-ledger round trips preserve bounded JSON source extensions under one
sanitizer; canonical fields win, and prototype keys are excluded. This is
forward-compatible source identity, not support for arbitrary future schemas.

### Coordination and Intelligence Layer

Canonical product objects:

- Workspace
- Initiative
- Project / Context Group (a durable Exawatt-owned grouping record with an
  opaque id, renameable label, and optional local-folder binding; Agents join
  it by id, and it is not a structural parent of Agent)
- Agent
- Session
- Decision
- Approval
- Event
- Artifact
- Consumption
- Context Signal
- Secret / Credential
- Agent Source / Harness
- Gateway
- Policy / Budget

This layer should hide source-specific plumbing from the UI.

Agent identity is a versioned product projection over preserved source-native
topology (decision `0037`). The primary roster shows addressable coworkers. A
configured OpenClaw Agent projects to one durable Exawatt Agent while its main,
channel, cron, helper, and spawned Sessions stay subordinate. Current local
coding launches project to mission-bound Agents above their provider Sessions.
Raw source IDs, kinds, lineage, and freshness remain intact so a later
projection can be rebuilt without rewriting the source.

This layer also owns translation, durable decisions, context signals, policies,
budgets, approvals, and consumption records.

This layer also owns UI-facing view models and command contracts that are shared by multiple UI regimes. These presentation models must be source-agnostic, deterministic, pure TypeScript, and testable without React, DOM, Electron, or Three.js.

Session-continuity diagnostics are a local, explainable projection owned here,
not an opaque source status and not a hosted-control-plane invention. The
projection may combine source-observed Events, Consumption, intervention
patterns, compaction boundaries, declared plan/progress state, and
completion/review Artifacts. Every signal retains its basis and freshness; a
small repeatable harness-aware probe may add evidence about one capability but
can never certify the quality of all work. A hosted control plane may aggregate
the same projection across a Workspace without changing its semantics.

Session context inference follows one source-agnostic evidence contract. The
desktop supplies bounded, redacted operator instructions through trusted IPC;
an authenticated hosted endpoint applies quota and server-held model
credentials; Electron main accepts only validated structured results and owns
the last-good durable label. PTY output is not label evidence. Hosted failure
retains existing state rather than invoking a competing local summarizer
(decision `0019`). Explicit label votes/corrections and general product reports
use an authenticated Supabase-backed feedback intake with private optional
attachments. The renderer submits through the distribution-declared
`services.productFeedback` V1 endpoint; without it the intake is unavailable
before account/session work and no request is possible. Inference excerpts
themselves are not persisted.

The inferred label feeds one pure display-identity projector in
`@exawatt/ui-model` (`sessionDisplayCopy`). Explicit operator names remain
first; otherwise meaningful purpose leads Session re-entry, with source/harness
identity as searchable supporting metadata. Agent, Team, palette and Fleet
consume this identity without owning separate provider-specific naming rules.
Persisted labels remain last-good context for paused Sessions; a live main-owned
label supersedes an older saved copy. Lifecycle styling does not dim the purpose
of a stopped Session.


ENG-025 F7 retains one renderer-lifetime feedback draft/attempt store behind
keyboard, palette and Help entry commands. One Radix-hosted dialog retains the
report through editing, sending and recovery; `FeedbackComposerView` presents
the frozen report after Send. Shared Dialog owns focus on mount and retained
logical reopen. Its bounded body scrolls while Close and actions remain visible.
The shared image path validates paste, drop and file selection. Capture and
read channels use `useLatestRequest`; submission freezes payload, original
context, evidence and idempotency key independently. A complete receipt clears
only the matching draft; accepted text with a missing requested image remains
partial. Explicit retry reuses the attempt, and a 30-second foreground deadline
leaves a timed-out result unconfirmed rather than claiming rollback. Because
the renderer posts to the hosted route itself, every send that does not simply
succeed is handed to main over `feedback:record-delivery` and written to
`logs/main.jsonl` (`feedback.send-failed`, `feedback.send-partial`,
`feedback.sent-after-retry`, `feedback.sent-without-image`) with its stage,
failure class, status, duration and attempt id, and never the report's
content. Both sides reconstruct diagnostic names and messages from the
failure class. Neither copies exception text, headers or service prose.
One classification (`src/lib/feedback/delivery.ts`) feeds that record, the composer's wording and the analytics count. The screenshot and
app-details reads each have a deadline (`src/lib/feedback/evidence.ts`; main
bounds `capturePage()` itself), so opening the composer cannot hang. Retry
permission honors the service's explicit flag independently of failure certainty;
a later refused retry cannot prove an earlier lost-response write absent. Saved
or unconfirmed attempts reopen in their retained workflow, and an unknown result
offers same-key retry without creating another report through Edit. Explicitly
refused attempts may be edited. Optional diagnostics never block text editing
or text-only Send; freezing a submission invalidates unfinished evidence reads
so they cannot advance the draft revision afterward. Account
change/sign-out and provider unmount drop private in-memory draft/attempt data;
restart persistence and automatic retry are not implemented.

The hosted V1 route fingerprints immutable report fields and image bytes;
duplicate responses reconcile stored evidence, changed same-key content is
rejected, and concurrent image recovery shares an owned private object path.
The authenticated INSERT allowlist includes the request fingerprint while
identity and triage fields remain protected. The V1 base64 image budget is
3 MiB decoded; serialized UTF-8 requests are capped at 4,500,000 bytes before
transport and at the route boundary. Real authenticated receipt/row and private
image read-back prove delivery separately from deployment or installation.
Shared `DialogContent` owns Radix-observed named CSS presence (240ms
enter/160ms exit) with a typed `motion: auto | none` override; capture uses `none`
to remove the overlay immediately. Cmd+K adopts comfortable shared presentation,
keyboard footer and selected enabled Return cue while cmdk retains selection.
Bounded content expansion keeps text unscaled and honors reduced motion;
state snapshots, cloned plates and guessed animation delays are absent. One
notice lane owns placement for update, hint and chord notices while callers
retain actions and lifetime. Feedback remains in its own dialog workflow.
These presentation owners do not replace Agent status or
attention scheduling.

Goal visual identity is a downstream projection of that accepted Session
context, never a second classifier. Electron main creates a new revision only
for the first accepted label, an Objective Engine `new_context` result, or an
explicit operator correction; `same_context` preserves the current asset. The
renderer consumes one source-neutral `GoalVisual` contract with deterministic
fallback, while Demo supplies the same contract without network I/O.

Live generation crosses an authenticated hosted boundary with only the
accepted label and a one-way Project identity. The FAL prototype credential
stays server-side. The hosted route derives a deterministic identity, seed,
natural scene family, palette, atmosphere, and composition; only that generic
recipe and seed reach FAL, never the accepted label. The route checks per-user
quota and a private Supabase cache, disables provider payload retention,
safety-checks the request, downloads a bounded result from a trusted provider
host, and immediately stores it privately. Electron and renderer receive no
raw instruction, terminal output, local path, Project name, provider URL, or
provider credential. Failure, offline use, quota, or safety rejection remains
a complete deterministic Team tile.

#### Public operator statistics projection

ENG-035 adds an opt-in public projection over existing Session and Consumption
facts; it does not add `Agentmaxxing` as a canonical object or make the hosted
leaderboard the source of local truth. `@exawatt/core` owns source-neutral Run
facts, deterministic Run/day derivation, agent-hours/hands-off/peak-fleet/tokens
rank semantics, activity-graph levels, and a strict versioned publish allowlist.
Every limit of that allowlist is defined once, in
`packages/core/src/operator-stats/contract.ts`, and the producer, the validator,
the service client, the public JSON Schema, and the Supabase CHECK constraints
read or are parity-tested against it (BUG-164). Source adapters may improve
their evidence over time without changing the public contract. The initial
historical adapter derives conservative activity intervals from timestamped
Claude Code and Codex Consumption samples, splits each provider Session into
Runs at an hour of inactivity and at the 31-day Run ceiling (a Session is
resumed across days and weeks; a Run is not), and keeps reported, observed,
derived, and unavailable assurance explicit.

The desktop privilege boundary remains narrow and preference-governed. Electron
main's incremental Consumption service is the only reader of machine-local
harness logs, and it reads them off main's thread: each pass runs on a worker
thread of its own (`scan-worker.ts`), and main merges that pass's
messages, each bounded by one read chunk's parse. Operator stats requests a settled, samples-only projection from
that service and never starts a second corpus scan or assembles unrelated plan-
window history. The renderer schedules the scan only while the durable, off-by-
default `operatorProfile.autoPublish` preference is on, then receives only
sanitized daily and Run aggregates, already cut by the core planner into
publications that each fit the hosted contract (`operator-stats:plan`). The
planner quarantines any row that fails its bounds, with the reason written to
the diagnostics log, rather than letting one row refuse the rest, and it never
covers a date at or before the sample window's persisted prune line, so a
narrower retention horizon can shorten what is republished but can never
replace hosted history with the absence of local samples. Local source
identifiers are hashed before
they become public idempotency keys and public Run ids; prompts, responses,
code, repositories, Projects, branches, paths, filenames, diffs, and raw
Session ids are absent from the IPC and network schemas.

The consent boundary, last successful sync, cached hosted visibility, the
publication cursor (last covered local date and the Run derivation the hosted
history reflects), and the last failed sync live beside that preference in
Electron's settings store, written by main through `operator-stats:record`,
which also logs every failure to `logs/main.jsonl`. Packaged Electron serves
each launch from a different localhost port, so these records need durable
storage outside renderer `localStorage`. Hosted calls carry a client deadline
and the executor has its own. It records the step that timed out and ignores
late replies. The panel and executor share bounded account checks
(`src/lib/operator-stats/account.ts`). Only a confirmed absence offers sign-in
or GitHub linking. An unanswered check fails the sync or offers a panel retry.
Panel-only checks use `operator-stats:account-failed` to log the step and
timeout flag without changing the durable sync outcome. An owner-only
authenticated metadata read recovers the original hosted `joined_at` boundary
for profiles created before this repair; new profiles anchor at the switch-on
instant and never upload pre-consent history. The renderer owns account auth,
GitHub identity resolution, and the coalesced launch/interval/manual POST
through the distribution-declared `services.operatorStats` V1 endpoint. With
that capability absent it creates no account client, reads no auth, installs no
schedule, scans nothing, and reports publishing as unavailable rather than
signed out.
Pausing stops future writes, while disabling public visibility also pauses and
does not delete or mutate local history.

The hosted boundary accepts only the versioned allowlist after authenticated
GitHub identity resolution. Each publication body (schema 2) declares the
operator-local dates it covers, at most 31, and a server RPC atomically
replaces that operator's rows for exactly those dates, so a request stays
bounded however long the history grows and retries cannot inflate totals. A
routine sync republishes the trailing week after its cursor; a new derivation
republishes everything retained since consent, oldest first. The route logs
the field-level reason for every refusal and answers a database refusal as a
final `400`, never a retryable outage. "This week" on the public board is each
operator's own last seven local days, and the public profile carries its last
sync time. The underlying
Supabase profile, day, and Run tables remain row-owned and unavailable to
anonymous callers. Anonymous leaderboard, profile, and Run reads go through
allowlisted security-definer functions that filter on the profile's enabled
state. Public values are therefore recorded by Exawatt with stated assurance,
not independently verified claims. GitHub seeds V1 identity, while the stored
identity shape remains provider-neutral for later operator classes.

A device-local preference defaults goal visuals on and gates both sides of the
projection. Electron persists the preference in its settings store and stops
future hosted requests in main; hosted web persists it in versioned browser
storage. Both sources drive the same app-global renderer snapshot, so off
removes the backdrop in Team without deleting cached assets or changing
accepted goal truth; on resumes from the private cache or current accepted
goal.

#### Agency control spine

Visibility, authorization, evidence, and enforcement form a cross-cutting spine
through the existing Coordination objects. This is not a fourth layer, a
separate service, or a new integration project. It is the contract that lets
Events, Decisions, Approvals, Policies, Artifacts, Consumption, and Agent Source
adapters explain agent activity consistently as Exawatt grows.

Where a source provides the information, the normalized contract distinguishes:

1. the Agent's declared intent or proposed action;
2. the effective Policy and any human Approval;
3. the attempted action;
4. the resulting real-world effect;
5. evidence or an Artifact supporting that result;
6. provenance for what was reported, observed, authorized, enforced, and
   verified.

These are independent assurance facets, not one boolean safety score. Unknown
or unsupported facets remain visible. A provider-reported tool call, an
OS-observed network connection, a broker-enforced spend limit, and a
receipt-verified payment can therefore coexist without Exawatt overstating what
it knows.

The near-term enforcement boundary remains the Agent Source / Harness and any
security model the user brings with it. Exawatt may request a provider launch
policy and normalize source-reported activity, but it does not yet independently
mediate general network access, email, messages, payments, or other real-world
actions. Current UI must name the enforcing system and must not turn missing
telemetry into a claim that an action was safe or did not occur.

#### Runtime capability discovery

An installed plugin, listed skill, or exposed tool description is advertised
capability metadata, not proof that the active Agent Session has a connected
runtime backend. Agent Source adapters must keep advertised, runtime-available,
authorized, and verified capability states distinct. A failed discovery must
remain explicitly unavailable rather than being inferred as working from the
presence of instructions or a tool launcher.

This distinction is already observable in the current Codex path. Exawatt
launches Codex CLI inside a PTY. OpenAI's built-in Browser is supplied by the
ChatGPT desktop/web host and is not available to Codex CLI. A CLI Session can
therefore receive the installed Browser plugin's skill and Node execution tool
while browser discovery returns zero backends. Direct page retrieval may still
be a valid lower-fidelity fallback for public semantic content, but it is not
evidence of rendered layout, interaction, authenticated state, hover behavior,
or responsive behavior. The verified 2026-07-22 trace and supported alternatives
are recorded in the
[Agent Terminal Workspace project history](projects/agent-terminal-workspace.md#dogfood-investigation-codex-browser-capability-boundary-2026-07-22). The Codex disclosure links to the desktop handoff and the tested project-scoped MCP path in the [browser setup guide](../product/guides/codex-browser.md).

Codex delegation uses a separate read-side boundary without taking ownership
of that PTY Session. Electron version- and shape-probes the installed Codex
app-server, correlates the Session's exact provider thread ID to source-owned
descendant IDs, and translates reported lifecycle into the shared delegation
model. Reconnect replaces the observation from a fresh descendant snapshot.
The shared monitor applies each child census atomically, accepts source-proven
resumption over delta-event tombstones, and emits completion only for explicit
completed turns. Root turn observation reads typed items and the
latest lifecycle independently of child rendering. The installed source can
report a live TUI turn as interrupted without a completion timestamp; that is
unknown, not positive completion. Per-question identities and exact replies
own asynchronous request resolution. Bounded continuation reports partial
coverage explicitly and commits its cursor only after a successful observation;
missing pages or a connection outage cannot resolve a request. Root/census
ordering prevents completion from racing newly observed children, while silent
recovery restores known truth without re-alerting an old result. One `census` event owns that reconciliation for every adapter:
Claude Code's `Stop` and `SubagentStop` carry the harness's own `background_tasks`
census and the adapter applies it on every boundary, so a lost start or stop
cannot outlive the next one. A reported child is the source's claim, retired
only by the source (ENG-023 D7 as amended 2026-10-05, BUG-258): silence is not
evidence about a background child. If hooks go missing, a quiet parent can
prompt a bounded check of Claude Code's own subagent records (BUG-358).
Only a matching completed transcript turn and a current finish mark can
replace a missing child stop. Unknown evidence leaves the child listed and
records `delegation.census-unverified`. Inference reclaims only the parent's own
abandoned turn after the stale bound with no gate open, leaving a
`delegation.turn-reclaimed` line in `logs/main.jsonl`; a ledger's default
`ownTurn` is never read as a report (`ownTurnKnown`, BUG-257).

Non-Agent background work is an independent fact (BUG-145): the same source
census retains running/pending monitors, shells, workflows and future task kinds
as identity/type-only `backgroundTasks`, never as delegated Agent children.
`@exawatt/core`'s `sessionHasBackgroundWork` owns their shared busy predicate for
main-process attention, Session glyphs and Fleet projection. A foreground Stop
or ambient bell cannot imply operator input while that work remains reported;
a later census also corrects an earlier inferred bell/result. Explicit reported
questions and approvals keep precedence. Silence cannot expire these tasks:
monitors may intentionally produce no output until an event. A source census
replaces them atomically; Session exit drops them. Missing census fields preserve
the last observation, and no claim of task completion is invented. This narrows
the PTY-silence expiry rule to Sessions without reported non-Agent work.

Poll generations reject stale identity responses; one failed
Session read cannot withdraw another Session's successful census. Child read
failures also cannot withdraw independently verified siblings: ambiguous
children share only their immediate parent's activity-read failure domain.
Missing activity is unknown, never idle. Process callbacks are scoped to their
connection generation. `DelegationObservations` separately aggregates runtime
complete/partial/unavailable coverage across active Sessions into the source
registry's delegation fact. That fact overlays cached discovery and streams to
Settings; it neither changes launch readiness nor manufactures parent turn
truth. Successful empty and unavailable censuses remain distinguishable there.
See decision `0040` for the failure-domain and presentation contract.
An unavailable or incompatible protocol withdraws the observation to absent;
files, worktrees, process trees, and terminal text are never delegation
evidence.

#### Delegation census and planned launch context (ENG-023 D6/D8)

The [researched execution brief](projects/delegation-visibility.md#2026-09-18--d6-and-d8-execution-brief-truthful-delegation-end-to-end)
and proposed decision `0041` extend the existing owners rather than introducing
another orchestration layer. Source/lifecycle adapters retain scoped identity,
immediate-parent lineage and root coverage; shared `ui-model` selectors own the
full census, same-entity query, match/context sets and exact summaries before
bounded DOM/WebGL projection. The D6 foundation places `selectFleetCensus` ahead
of spatial layout, so exact population and parent-command counts do not come
from capped drawing pieces. Parent Agent, delegated-run and bulk-command
counts remain distinct. Production-wide child query and complete inspection
remain unfinished: the operator deferred the Project-count popover on
2026-10-04. Its saved study is not an adopted product interaction; future
inspection must consume the full census rather than a drawing payload.

Separately, Electron main prepares an optional Exawatt environmental contribution
and a safe launch-generation receipt; each source adapter must prove instruction
preservation and model adoption for its supported fresh/resume paths. Operator
task, provider configuration, hook credentials and future Types keep separate
custody. Only Exawatt-authored text enters the receipt. Prepared, supplied and
verified adoption are distinct; external attachment is not prompt delivery.
These are planned contracts, not current runtime capabilities. The operator
confirmed the UX direction on 2026-09-18: context delivery is silent by default,
with safe details available on demand. New visual states still require gallery
review before production wiring.

#### Agent Source registry and connection truth

Settings consumes a source-agnostic Agent Source registry rather than reading
PTY launch helpers directly. A configured source record combines a source
adapter with user-scoped instance metadata: display name, endpoint or local
installation, placement (`local`, `customer-hosted`, or `exawatt-hosted`),
minimum exposed identity, credential owner, and last successful observation.
Multiple records may use the same adapter.

The production desktop path implements that boundary in Electron main. A
versioned, generated declaration contract owns stable adapter identity,
presentation, supported actions, and capability claims for both main and
renderer. Runtime observations remain main-process evidence. This prevents UI
defaults, source probes, and launch code from becoming competing registries.
Source-specific CLI/config/protocol inspection stays behind a renderer-safe IPC
surface; Settings and the Agent composer consume the same normalized
snapshots, through one renderer reader (`useAgentSourceRegistry`) that paints
this machine's persisted last-known-good first and revalidates behind the
surface. Every snapshot declares its `observation` (`live`, `remembered`,
`declared`) beside its probe coverage, and one shared verdict
(`agentSourceLaunchVerdict`) names the fact that blocks a launch: only a live
negative the source cannot repair by running refuses (not installed,
incompatible, failed checks); a remembered negative and a sign-in negative
inform and never veto (decision `0043`). Surfaces render `checking`,
`known`, `stale` and `unobserved` as different things, by age. The separate OpenClaw live transport uses an opaque, owner-bound
Electron-main capability rather than returning config or credentials to the
renderer. Every local CLI source declared in `contracts/agent-sources.json` is a launch-capable
local record; the contract is the one place a source is declared, and generated id lists, runtime
guards and exhaustive per-harness tables (inspector, model catalog, native history, launch
descriptor) make the compiler name every implementation a new source still owes (ENG-003 S5.1). Local
OpenClaw reachability is established only by a successful gateway protocol
status command, not by config presence or an open TCP port. Demo Mode is a
built-in record whose facts use simulated provenance. The renderer receives
neither provider credentials nor OpenClaw connection secrets.

The adapter reports independent installation, reachability, authentication,
identity, compatibility, capability, freshness, provenance, and evidence-basis
facets. `Declared` says what an adapter contract supports, `observed` records a
bounded runtime check, and `simulated` identifies Demo evidence; one basis may
never be promoted into another. A pure view-model derivation produces the
compact registry state (`ready`,
`connecting`, `action required`, `degraded`, `unavailable`, `not installed`,
`incompatible`, or `unknown`) without discarding the facts that explain it.
Demo Mode enters below this boundary and emits the same contract with simulated
provenance.

Discovery is evidence-bearing. Each catalog or capability snapshot names the
source mechanism and observation time. A capability is declared only where a
mechanism was verified on a real install; Grok Build's delegation reporting is
declared UNOBSERVABLE because its interactive TUI accepts no per-launch hook
seam and relocating its state home would move the operator's sign-in,
configuration, folder trust, and session corpus with it. Codex's supported machine-readable
model command populates its live catalog. OpenCode's bounded verbose catalog
provides source-reported `provider/model` identity and records exact per-model
variant keys. Its 1.3.4 root TUI has no `--variant` flag, so Electron creates a
collision-resistant primary agent containing the selected model, exact
variant, and ordered permission policy, injects it through a guarded
`OPENCODE_CONFIG_CONTENT`, and selects it with `--agent`. Global config, a
user-owned `OPENCODE_CONFIG`, and project config continue to merge; an existing
content value is preserved and makes launch unavailable rather than being
replaced. Exawatt does not read its full resolved config to recover a model
because that document may contain provider settings. Claude Code exposes the account-aware
rows from its native `/model` interface through an SDK `initialize` control
response. If that live probe is unavailable, its adapter returns only observed
configured values or an account-default sentinel and source-owned selection
action. Product code never promotes fixture aliases into source truth.

Every harness configuration or credential file (Claude layered settings,
Codex `config.toml`, Qwen and Antigravity settings, OpenClaw `openclaw.json` and its secret
files) is read through one boundary, `readConfigFile` in
`@exawatt/core/server`, with the owning program's own grammar: Claude's
strict JSON with a byte-order mark skipped and a blank file empty, Codex's
TOML 1.1, the gemini-cli family's JSON with comments, OpenClaw's JSON5. It
answers `missing`, `unreadable` with its cause, or `ok`, and a caller never
folds `unreadable` into `missing` (BUG-245): an unreadable file makes the
facts it would decide `unknown` and unobserved, and a model catalog read
through one carries `configurationUnreadable` and is never cached over a
complete one. `electron/main/file-read-fallback.ratchet.test.ts` fails on a
new `catch` that swallows a file read into an empty value.

The registry exposes global source/account facts. The workspace resolves a separate
Project-effective launch view by combining source facts, Project draft state,
and environment policy. This separation prevents an account default in
Settings from masquerading as the model a particular Agent will launch.

#### Agent projection and remote attachment

The projection boundary is additive and versioned:

```text
(configuredSourceId, nativeAgentId)
  -> exawattAgentId
  -> projectId
  -> optional displayNameOverride
  -> projectionVersion
```

ENG-010 C0 implemented this as the exported `@exawatt/core` Agent projection
kernel in `packages/core/src/agent-projection.ts`. Its pure boundary accepts
source-qualified topology snapshots plus an explicit projection plan and
returns either a deterministic coworker projection with diagnostics or
fail-closed structural errors. The plan and output carry the projection
version; snapshots and individual mapping records do not. The kernel owns no
transport, persistence, credential access, or UI policy. It accepts
`observed`, `declared`, and `simulated` through one evidence-basis contract.
C1-C5 integrated it with saved customer-hosted sources, authoritative
reattachment, and Demo/Live lifecycle contracts. H2 added the source-granted
conversation seam and one Agent/Team/Fleet navigation path. The final packaged
gate proves authority-gated command and recovery through the real
preload/IPC/runtime/UI; the exact installed official app proves the same
identities and open paths against the operator's two live SSH-alias Gateways.

The C0 topology snapshot retains native Agent and Session/context IDs, kinds,
lineage, primary-conversation roles, timestamps, placement, Gateway identity,
observation time, and one snapshot-level evidence basis. It deliberately owns
neither a transport cursor nor persisted connection state. C1's broader source
and connection snapshots add freshness and assurance facts plus an optional
durable replay position only when an adapter can substantiate one. A mapping
edit changes only Exawatt. Detach never deletes or edits a remote Agent,
workspace, history, automation, or credential.
A configured source may expose several Agents; a Gateway is not automatically
a Project. Initial attach suggests one editable Project per imported Agent and
permits explicit existing/shared mappings.

ENG-010's first mile adds customer-hosted OpenClaw through the existing source
registry. SSH may bootstrap an authenticated tunnel, but source observation
uses the OpenClaw Gateway protocol rather than shell-scraping remote files. The
connection record retains placement, credential owner, compatibility,
capabilities, freshness, authoritative resnapshot strategy, and any
source-declared durable replay position; secrets remain in source-owned SSH
configuration or OS-protected encrypted storage behind Electron main. Opening
an Agent resolves its declared primary conversation rather than guessing from
recent activity; OpenClaw maps that role to the configured Agent's exact `main`
Session.

Connection state is orthogonal to Agent and Session work state. Quitting or
closing Exawatt disconnects observation only; a remote Agent may continue.
Relaunch restores the same projection, replaces cached views from authoritative
snapshots, and reconciles subsequent events idempotently by stable source/run
identity. Connection-local event sequence is never promoted into a durable
cursor. `Live`, `Reconnecting`, `Stale`, and `Unavailable` therefore cannot be
collapsed into running/stopped or the D40 work-state protocol. Source commands
remain capability-declared exact verbs; disconnect is not pause, and a fresh
context is not resume. Generic remote Pause is a resumable-continuity contract:
the adapter must name and verify what active work, queued work, or triggers are
halted and preserve the same source-native work for Resume. Exawatt does not
fake that contract with a prompt, cron mutation, Gateway stop, or VPS shutdown.

Demo Mode enters below the same configured-source, projection, placement,
primary-conversation, freshness, resnapshot, and optional replay boundary with
simulated evidence. H1 shipped read-only attachment first. H2 subsequently
added source-granted primary-conversation command authority; it did not add
generic Pause, schedule/configuration mutation, Gateway control, or VPS
lifecycle control.

#### Launch Configuration runtime

The shared Launch Configuration domain in `@exawatt/core` owns a versioned
app-wide pool with stable Agent/Shell variants, structural deduplication,
deterministic per-Project usage, and Project-local pins. Electron main persists
that state atomically in the desktop settings store and exposes validated IPC;
the renderer adapter never becomes a second storage owner. Only a confirmed
successful Agent or Shell launch records usage. Selection, edits, explicit
naming, failed starts, and abandoned composer work do not train frecency.

The workspace combines that pool with the normalized Agent Source registry and
source-native model catalogs to produce one Project-ranked selector. The task,
ribbon, Customize, All catalog, `⌘K`, and launch request use the same exact
configuration identity and launch translation. Configured source and model
(and later Type) are identity; effort is an independent axis the configuration
carries from its last launch or naming, offered only where the chosen model
declares it (`launch-axes.ts` carries a chosen effort across a model change for
the launcher and a running Agent's model control alike), and stored pools that keyed effort
into identity collapse on read (BUG-334). Permission, worktree/branch, and
roadmap association remain per-launch modifiers. Core owns the default
permission mode; main resolves each launch's mode once and records it on the
Session as `launchPermissionMode`, which the Agent's context row states
(BUG-331). Readiness is revalidated at spawn, and
an unavailable saved configuration remains inspectable rather than being
silently translated to another source or model. Agent Type remains a future
axis; a friendly configuration name is not a Type.

Shell is a distinct union variant presented beside Agents. It has no source,
model, effort, Type, or Agent permission and the composer never sends task text
to it. Session Clone uses the same available Agent targets but a separate
fresh-launch handoff boundary: a bounded Exawatt-owned goal/context prompt
starts a distinct Session, preserves the original, and carries no provider
resume identity. Shell and unavailable configurations cannot be Clone targets.

Registry transport failure is an explicit unavailable or stale state. Renderer
fallback declarations are informational and never launch-capable. Electron
main validates the selected source at every Agent-spawn boundary against
main-owned evidence no more than five seconds old, so a stale or unavailable
renderer cannot bypass launch truth without making ordinary launch incur two
additional CLI probes.

Local source authentication remains harness-owned: every local source
declares its sign-in command (and Claude Code its own model picker) in
`contracts/agent-sources.json`, and every surface runs it the same way, as a
Shell tab in Exawatt typing that command, where the source signs in on its own
terms; Recheck reads the result (BUG-275). Nothing drives another app, so no
Apple Events entitlement is needed; main's only source action is opening the
installation guide. Provider tokens do not cross into the renderer or Exawatt
storage. Whether a saved setup's model launches is one predicate,
`agentModelAvailability` in `@exawatt/core`: only the source's own live
catalog can refuse a model, a listed model with a modifier the source accepts
(Claude Code's `[1m]`) is listed, and an unanswered catalog refuses nothing
(BUG-283). Missing local CLIs
offer a fixed, adapter-declared installation guide rather than a nonfunctional
connection action. Subscription-backed harness entitlement and
metered API authentication are distinct source-owned modes; Exawatt does not
require the latter when the former makes the harness launchable. Consumption
observation remains a separate evidence channel and must not be used to infer
the source's billing mode or unreported plan headroom.

Remote Gateway and future custom-source credentials may be held as narrowly
scoped, OS-protected encrypted connection material behind Electron main. That
is an explicit seam, not ENG-009's general Secrets/Credentials broker.

The same contracts leave a deliberate future seam for Exawatt to become a
Harness or compose with policy engines, credential brokers, restricted
runtimes, network controls, and typed action providers. Those components can
add enforcement or verification without changing the canonical object model or
requiring the UI to understand provider-specific mechanics. This is an
architectural affordance, not authorization to build those integrations now.

Policy resolution is hierarchical. A future managed Workspace can set absolute
ceilings that personal Agent or Session settings and YOLO mode cannot bypass.
Until that managed policy layer is built, personal launch policy should
continue to delegate to the chosen harness rather than conflict with an
illusory Exawatt policy engine.

Two product defaults remain open and belong to existing roadmap work:

- ENG-006 must decide whether the normal Approval scope is one action, a class
  of actions, or a bounded Session mandate.
- ENG-003 must decide whether redacted activity metadata is retained locally by
  default while detailed arguments/content are opt-in, or whether all durable
  evidence requires opt-in. Credentials and secret values are never activity
  evidence.

### Agent Infrastructure Layer

Provider/runtime boundaries:

- Agent Source / Harness adapters
- local OpenClaw gateway
- customer-hosted and Exawatt-hosted OpenClaw gateways
- Codex / Claude Code / OpenCode / Grok Build / Qwen Code / Gemini (Antigravity CLI) adapters
- Demo Harness / Demo Scenario Source
- custom harnesses
- local machine
- Supabase
- Electron main/preload process
- hosted VPS instances, starting with Hetzner
- hosted Exawatt control plane

The UI should depend on normalized Exawatt concepts, not raw provider-specific payloads.

### Agent-to-agent bus (ENG-029 C4)

Decision `0052`: Exawatt is the bus between Agents of any harness, realtime
and unpoliced, every message logged. It rides the ENG-023 loopback channel
(`/bus/<verb>` beside `/hook` and `/guard`, with a per-launch BUS token kept
apart from the hook token) and has no second channel. The core in
`electron/main/bus/` addresses (the durable Session id; `@handle` from the
display name; scope is the Project), stamps (`from` is Exawatt's, never the
model's), logs through the `BusStore` seam, and delivers through the door the
recipient harness's launch descriptor declares (`messaging.agent`,
`messaging.operator`); it never branches on a harness id. Transports live in
`electron/main/bus/transports/`: Claude Code's per-session socket, `codex
queue`, the terminal (bracketed paste, Enter as its own write), and
`undeliverable`. A door declares the recipient states it must not type into
(`starting`, `running`, `blocked`, read from the existing turn truth and the
terminal) and the core holds a message there and releases it on the event
that ends that state. The outbound door is a POSIX `exawatt` script Exawatt
writes into `userData/bus/bin` and prepends to each launched Session's PATH
through the session manager's launch-environment seam, with
`EXAWATT_BUS_PORT`, `EXAWATT_BUS_TOKEN` and `EXAWATT_SESSION_ID`. The
renderer reaches it as `window.electron.bus` (`bus:send`, `bus:list`,
`bus:thread`, push `bus:message`); the renderer is always the operator.

The second outbound door (B2) is the Exawatt MCP server
(`electron/main/bus/mcp-server.ts`: `exawatt_list_agents`,
`exawatt_send_message`, `exawatt_read_inbox` over stdio). It is another way
onto the same `/bus/<verb>` paths with the same token, never a second send.
The file is self-contained (Node built-ins only); main copies its compiled
form to `userData/bus/bin/exawatt-mcp.cjs` and a harness runs it with
Exawatt's own executable under `ELECTRON_RUN_AS_NODE`, so nothing is shipped
for it (BUG-030). A harness takes it through `messaging.outbound.mcp` in its
launch descriptor: a per-launch `--mcp-config` file for Claude Code, `-c
mcp_servers.exawatt.*` arguments for Codex (the token forwarded by name in
`env_vars`, never on the argv), `.agents/mcp_config.json` in Antigravity's
per-launch `--add-dir` directory; null for the rest. The session manager
hands over the server the launch-environment provider offers without knowing
what it is. A stamped message names the recipient's send tool first when its
harness declares the door, because Codex's workspace-write sandbox refuses
the `exawatt` command's loopback request.

A message is one delivery to named recipients (2026-11-04, BUG-329): the
envelope's `to` lists every recipient, the ledger logs it once with each
recipient's delivery history, and each recipient's text names the others by
address (a peer's stamp line, or one line ahead of an operator message that
is not a `/` command). An addressing failure refuses the whole send. The
message is logged before any door is asked (BUG-357), each direct recipient
as `unknown` until its door answers, so a hand-over Exawatt did not survive
is in the ledger as unconfirmed, not missing; a message the ledger cannot
take is refused and handed to nobody. A door has 30 s to answer: past that
the delivery reads `unknown`, the recipient's line moves on to the next
message, and what the door says later is logged as the next delivery change.
The dispatcher rechecks the recipient after waiting in line and before
typing. It never presses Enter into a question that opened during the paste.
The dispatcher watches turns from handoff. A turn that races the queue
acknowledgment leaves the message unconfirmed. A turn after acknowledgment
counts even while the delivery update is still being written. Ledger calls have a 10 s deadline. A file with stalled I/O refuses
new work until that operation settles. A failed prune cannot undo an append
and blocks growth until maintenance succeeds. Ledger and deadline failures
are `bus.*` lines in `logs/main.jsonl`. As the
core hands a message to a door it tells the attention monitor whose turn the
message opens (`expectTurn`: the operator for an operator message, the peer
for a peer's note) and what a message delivered into a running turn becomes,
as the door declares (`midTurn`: Claude's socket joins that turn, a CLI queue
or a harness that queues pasted input runs it as the next one); a door that
did not deliver withdraws the claim. The monitor keeps one turn record per
Session: a turn opens in one place (`openTurn`), at a reported start, at work
given with no turn open, or at output with no turn open, never at output
resuming after a pause; it takes the oldest armed claim, else it is the
operator's. A turn another Agent started is quiet however it ends: its
result arrives read, the harness's own bell raises nothing, and it never
clears or replaces what the operator is owed; a request only he can answer
still raises. Alerts (the sound, the notification, the dock bounce) are
derived in one place from the visible projection rising
(`attentionVisibleRise` in `packages/core/src/session-attention.ts`), so a
sound always has a visible change and every source-caused visible rise
sounds (BUG-332, amended 2026-11-05; decision `0046`). Silence is measured on
the awake clock (`electron/main/pty/awake-clock.ts`, fed by the host power
observer), and only process output counts: the Session owner's `data` event
names its origin, so Exawatt's exit marker is not the harness speaking.

### Saved data and recovery (BUG-359)

Main owns atomic file replacement in `atomic-json-file.ts`. It syncs the
temporary file before rename and the parent directory where supported.
The workspace, settings and closed Sessions retain one previous generation.
A damaged document blocks writes across restarts. The storage health channel
offers restore or a fresh start for each interlocked store, including the
connected source registry, credentials and coworker assignments. Credential
writes retain no previous generation. The launch sweep removes abandoned
temporaries and SQLite snapshots. It keeps three set-asides per store and
kind, and all copies for any store still awaiting recovery.

A workspace queue turn expires after 15 seconds. An expired operation cannot
replace the file later. Main records a failed checkpoint, retries the newest
layout with backoff and tells windows until it succeeds. Remounts and
shutdown checkpoints use that pending layout, including when there are no
new harness identities. Recovery validates workspace structure before
removing the interlock. A future version stays untouched. Settings updates
start with one successful read. A field this version cannot interpret stays
on disk through unrelated changes. A versioned record replaced as a whole
keeps a superseded copy when normalization would lose data. Both settings
reads and pushes distinguish unreadable state from absent preferences.
Restoring settings keeps public profile publishing paused until the
operator explicitly enables it again (decision `0029`).

### Persistence size classes

Everything Exawatt writes under Electron `userData` declares a **size class**:
a stated bound (age, count, or bytes) and a named owner for eviction, enforced
where the value is written rather than where it is read. Decision `0039` holds
the rule and the three defects that produced it.

| store                           | shape                                                           | bound                                                                                                                                                                                                                                                                                                                                                     | eviction owner                                                                                               |
| ------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `workspace.json`                | small-object layout: ids, titles, cwds, lifecycle, drafts       | no large field may live here at all                                                                                                                                                                                                                                                                                                                       | —                                                                                                            |
| `goal-visuals/`                 | content-addressed side store, keyed by `GoalVisual.identityKey` | 64 entries / 48 MB                                                                                                                                                                                                                                                                                                                                        | the workspace save path, which is the only place that knows the referenced set                               |
| `consumption-scan/log-v1.jsonl` | append log compacted from live state                            | samples: 14 days behind the newest sample (an anchor no further than a day past wall time), widened to cover an active Operator-profile publication anchor and to the 400-day ceiling while that anchor is still unknown, re-read live at hydrate and after every pass (BUG-141); observations: 14 days; a Codex watermark's `seenSnapshots`: 256 entries | the scanner's sample sink and `parseCodexRollout`, both at the write; `retention-policy.ts` owns the horizon |
| `agent-model-catalogs.json`     | one row per `(engine, shell, cwd)`                              | 48 rows, 14 days, and a row whose `cwd` no longer exists                                                                                                                                                                                                                                                                                                  | `AgentModelCatalogCache.write`, plus one sweep on load                                                       |
| `agent-source-observations.json` | one row per Agent Source adapter: the last COMPLETE observation, keyed by adapter id | at most one row per declared adapter, none older than 30 days behind the newest row (an anchor no further than a day past wall time, `retentionAnchorMs`; a row stamped past that is evicted, BUG-182), all read through the same login shell as the newest write; an incomplete or simulated observation is never written | `AgentSourceObservationStore.remember`, plus one sweep on load |
| `bus/<project key>.jsonl` | the agent-to-agent ledger: one append-only file per Project, one message line naming every recipient, plus a line per recipient delivery change (v2; v1 single-recipient lines are still read) | 2,000 messages and 4 MB per Project, pruned to 75% of both by whole message (never mid-record); a damaged log is never pruned or read as empty | `JsonlBusStore`'s write path |
| `logs/harness-events.jsonl` | one content-free line per Session start, identity, exit, forget and harness event, per liveness stall, and per terminal bell raised or suppressed (`attention.bell`, with why) | 1 MB and one rotated generation; a minute's budget each for lifecycle (120), turn boundaries and gates (240), child and census traffic (120), liveness (60) and bells (60), so a team fan-out or a ringing TUI cannot crowd out a turn; no run cap, so a long-lived run keeps recording | `createDiagnosticsLog`'s rotation, bounded in `harness-event-log.ts` |

Two rules carry most of the weight. **A large per-Session artifact never rides
a small-object record**: it goes in a content-addressed side store, written
once and read on demand, so the record stays cheap to rewrite on a hot path.
And **an age bound is anchored on the data, not the clock** — at the newest
record seen — so a clock jump or a restored backup cannot empty a collection;
the data is trusted only as far as wall time plus a tolerance, so one misdated
record cannot empty it either. A bound whose policy input a later write can
change is a live read at every point of enforcement, never a value captured at
boot (BUG-141, incident `0023`).

## Object Model

`/architecture` uses the canonical nouns from `docs/product/concepts.md`:

- Workspace
- Initiative
- Project / Context Group (a durable Exawatt-owned grouping record with an
  opaque id, renameable label, and optional local-folder binding; Agents join
  it by id, and it is not a structural parent of Agent)
- Agent
- Session
- Event
- Artifact
- Consumption
- Decision
- Context Signal
- Secret / Credential
- Agent Source / Harness
- Gateway
- Policy / Budget
- Approval

## Current Implementation

Built:

- Next.js app shell
- Electron shell
- Supabase auth/data
- legacy Supabase demo task flow
- `@exawatt/core` OpenClaw JSON-RPC client, Electron-main credential/capability broker, adapters, FleetManager, and the Demo Workspace fixture transport (`DemoWorkspaceTransport`, alive since ENG-027 W14 through the seeded, deterministic `DemoFleetSimulation` tick over the authored fixture; the simulated `MockFleetTransport` is eval-only since ENG-027 W2)
- connected customer-hosted OpenClaw (ENG-010 C0-C5, ENG-033 H2):
  the source-qualified projection kernel, saved SSH-forwarded sources,
  OS-protected scoped device credentials, continuous authoritative observation,
  stable folder-optional Project mappings, primary-conversation history/send
  behind source-granted authority, and one Agent/Team/Fleet navigation path.
  The final packaged gate proves authority-gated send/reply and recovery; the
  exact installed official app proves both live SSH-alias Gateways, three
  source-qualified Agents, relaunch-stable identity/UI, and observation-only
  authority without leaving a new device on either source
- Workspace tenancy (ENG-027): Personal and Demo are `available` tenants behind the account-menu switcher; the Voltaic Grid Systems shared tenant is a non-activatable `preview` Workspace linking to `/organization`. **Demo** is the tenant identity and **Voltaic Grid Systems** is the separately modeled organization its fixtures portray. The Demo source runs the authored Voltaic fleet, pane content sources (transcripts / honest session records, never a PTY), demo ⌘K rows, Initiative projections, and the Voltaic consumption corpus through the production surfaces
- `@exawatt/ui-model` typed UI-facing fleet selectors and command contracts
- `/fleet/spatial` Fleet Operations Board (V2.0 active replacement of the
  superseded immersive 3D composition). Its route owns the viewport below the
  fixed application navigation; loading, scoped Workspaces, and Demo/Live
  inherit that slot. A flex/grid remainder sizes the board beneath wrapping
  chrome, and the selection inspector owns its scroll in stacked and side-rail
  layouts (BUG-143), without a second viewport calculation inside the renderer.
  Cramped windows scroll the route locally when its wrapping controls and the
  board's control-safe minimum cannot fit; document scrolling stays outside
  this application surface. The scene wrapper isolates in-world DOM label
  stacking beneath sibling board controls.
- Electron agent terminal workspace with real `node-pty` sessions rendered by
  xterm.js for every local CLI source and for shells, behind a session-manager boundary
- main owns each durable Session's process (BUG-305): `ensureRunning` is the
  one way a process starts, and it answers an ask for a Session already
  running, or already starting, with that process or that start; the
  readiness probe runs inside the start, so a second ask joins it rather than
  probing again. Every start reaches every window on `pty:start`, beside
  `pty:exit`. Hydration folds the starts and exits that arrive while it reads
  into the `pty:list` snapshot it restores from, and every later one moves the
  layout directly, so no window's view rests on one read taken at mount. A
  start lands on the tab holding its durable Session, or becomes a tab of its
  own, except while that window's own launch waits for its answer
- Session starts bound readiness, preparation and identity checkpointing.
  All stop requests share process-group shutdown and exit accounting.
  The history store distinguishes missing, readable and unreadable records,
  sets damaged files aside before replacement and retries failed saves.
  The closed-Session reap keeps tabs still in the saved layout (BUG-358).
- The workspace renderer (BUG-361) gates the Start screen and layout writes
  on a successful hydration. It retries unanswered essential reads, keeps
  saved labels and visual references until their restores answer, and offers
  retry on load failure. `SessionOperations` reconciles unanswered starts
  against pushes and `pty:list`. A retry asks for the same durable identity.
  A pending tab keeps its launch actions until one reply or push claims
  them, including the ledger transfer and guided Shell sign-in.
  An optimistic close restores the tab if the process is still running or
  the stop or archive cannot be confirmed. Reopen retains the selected
  entry across a lost reply and reconciles against Recently closed. Each
  pane isolates render failures. Keys and pastes queue behind replay.
  Terminal replay keeps one subscription through bounded retries, caps
  pending output, and takes a fresh snapshot if catch-up left a gap. WebGL
  loss falls back to the DOM renderer and retries acceleration when visible
- `logs/harness-events.jsonl` (BUG-102) records each Session's start, provider
  identity, exit (code, signal, whether Exawatt asked for the stop) and every
  event a harness reported through either transport with the truth it left,
  keyed by durable Session and provider conversation so it reads across a
  relaunch; PTY ids restart every launch. Content-free like `main.jsonl`,
  which no longer carries harness boundaries
- Electron-main turn-state ownership that distinguishes Agent work from PTY
  transport noise: output may establish working before a turn settles, while a
  quiet/BEL boundary latches finished until guaranteed operator engagement.
  Shells remain output-driven because they have no Agent turn contract
- source-reported delegation behind the same Electron-main projection: Claude
  Code contributes push hooks and Codex contributes a read-side app-server
  protocol snapshot. Both drive exact child identities through the shared
  Agent, Team, and Fleet view model; loss of a protocol observation is absent,
  never an inferred empty team or a synthetic child completion; a reported
  child expires when its coverage lapses (the harness census on every
  boundary, the PTY between them) rather than latching until process exit
- operator safety controls (ENG-044) on the same channel: `SAFETY_CONTROLS`
  in `@exawatt/core` declares each control once for Settings ▸ Safety and for
  Electron main; a control that is on adds one DECIDING hook to the launch
  (Claude Code `PreToolUse` matched to `Bash`), which the channel answers on
  its own `/guard` path through `electron/main/safety/` and never emits as an
  event. A kill the guard could not check is refused with its cause, never
  read as "nothing matched" (BUG-243); a target the shell decides at run time
  runs. Every refusal is `safety.denied` and every unjudged command
  `safety.undecided` in `logs/main.jsonl`
- permissions and grants (ENG-045) on the desktop bridge: `PERMISSIONS` in
  `@exawatt/core` declares each grant once (id, kind, why, primer copy, who
  enforces it, its System Settings pane) for Settings ▸ Permissions, for the
  first-party primer, and for Electron main, which owns every status read and
  every system prompt (`electron/main/permissions/`). The renderer holds a
  read-only snapshot and one door, `ensure(id, {reason})`; only an `ensure`
  the user primed with Continue raises macOS's prompt, and every native
  notification posts through one registry-checked path
  (`postNativeNotification`), because Electron's first `Notification.show()`
  raises the prompt on its own. A status that cannot be read is `unknown`,
  never `denied`, and `denied` read while a prompt is still up is not believed.
  Notification authorization is read and requested through a first-party
  N-API addon (`electron/native/notification-authorization.mm`, built by
  `electron:compile` on macOS, unpacked from the asar); a build without it
  reads `unknown`. The registry declares and explains and enforces nothing;
  macOS enforces the grant
- inert persisted Projects independent of Session tabs; a curated Project
  chooser with reviewed parent-folder import; the Start screen (ENG-046) as
  the empty-Project state, whose "Your projects" (shared with the chooser)
  opens harness-store suggestions through the same verb Browse uses; and a lightweight task + Launch
  Configuration ribbon + Start composer. Its selected configuration carries an
  exact configured source/model/effort identity; Customize carries
  source-agnostic launch-permission, worktree/branch, roadmap, and naming
  controls beside that identity. Personal permission defaults are
  persisted by Project and harness; the PTY/source boundary translates
  `prompt`, `auto`, and `unrestricted` into current Claude Code and Codex
  flags plus OpenCode's guarded unique launch agent. The same boundary
  discovers Codex's and OpenCode's live model catalogs and reads
  Claude Code's account-aware catalog over its SDK control protocol, keeps the resolved pair
  visible beside the source, and passes per-Agent overrides as launch data
  without rewriting harness configuration. Claude's production path contains
  no hard-coded provider catalog: it mirrors the rows its own `/model` menu
  reports, falls back only to observed configured values or the honest account
  default when live discovery is unavailable, and never invents provider aliases.
  OpenCode applies exact reported variants through that launch agent even
  though the root TUI has no `--variant` flag; an unavailable catalog remains
  explicitly source-default/unknown. Grok Build reports model IDs and a
  default through `grok models` and enumerates no per-model effort to any
  interface a PTY launch can read, so Exawatt declares its effort selection
  `source-owned` and shows no effort control rather than inventing one; its
  permission modes map one-to-one onto the source's own
  `default`/`auto`/`bypassPermissions`, and the launch pins the Exawatt
  directory with `--cwd` so a login-shell `cd` cannot relocate the Session.
  Qwen Code has neither a model list nor a sign-in status command, so both are
  read from its own settings file and reported as configured values, never as
  a working credential or an entitlement; its hooks are injected per launch
  through `QWEN_CODE_SYSTEM_DEFAULTS_PATH` and read by a Qwen-specific
  normalizer, because the event names match Claude Code's but their meanings
  do not, and a per-launch session filter drops posts from any other Qwen
  session that inherits the launch environment.
  Antigravity CLI (`agy`) lists its catalog through `agy models`, a network
  call that doubles as the sign-in evidence, and records its picker's choice
  as a label that the catalog matches to an id. Its hooks are commands only,
  carry no event name, and load from `.agents/hooks.json` in any workspace
  directory, so Exawatt writes one owner-only directory per launch and adds
  it with `--add-dir`, together with the launch directory, because an
  interactive `--add-dir` replaces the workspace rather than extending it;
  each subscribed event gets its own command, which
  wraps the payload in an envelope naming the event before posting it. The
  CLI has no flag to allocate a conversation id, so the first payload's
  `conversationId` becomes the Session's identity (`--conversation=<id>`
  resumes it), and posts naming another conversation are dropped. It reports
  no permission or question event, so "needs you" is declared absent, and
  `invoke_subagent` has no completion event, so delegation is declared
  unobservable. Its native history is the SQLite index
  `conversation_summaries.db`, read read-only through `node:sqlite`; the
  prompt-bearing `history.jsonl` and `preview` column are never read.
  Environment-owned effort constraints remain visible and non-editable because
  they outrank session flags. Successful launches alone train a Project-ranked
  app-wide Launch Configuration pool; Project pins, All/Customize, exact
  unavailable states, direct Shell, shared palette entries, and fresh-Session
  Clone sit on that one domain. The workspace chrome uses a measured
  single-row boundary: Projects fold before anything disappears, active tabs
  shrink before last-resort horizontal scrolling, and pointer-close stability
  and reduced-motion-safe transitions remain intact. Empty Projects remain open
  objects and stable-partition into a dormant tail after a short inactive dwell;
  only an explicit close removes the open group. The first authored change
  promotes task, source, model, effort, worktree/branch, and roadmap link into one
  persisted draft-tab record
- a source-agnostic Project catalog derived from durable workspace state. A
  Project has an opaque identity, renameable label, and optional local-folder
  binding; folderless Projects remain openable while path-dependent actions
  remain absent. The Electron workspace save broadcasts an authoritative
  change event through the
  preload boundary; FleetProvider refreshes the catalog and local Session
  inventory so Agent, Team, and Fleet render the same open Projects,
  including zero-Agent/zero-Session Projects. Local and customer-hosted Agents
  join the same stable Project identity when started or mapped.
- persisted project-grouped terminal sessions, attention state, keyboard-first
  command flows, split panes, and the exposé session overview
- persistent command-altitude navigation between the Agent, Team, and Fleet
  altitudes, with one route/transition command service,
  direct routes, shared shortcuts, last-altitude restore, URL-backed Fleet
  filters, session-local camera return, existing-PTY Agent handoff, and exact
  semantic board-address return
- `LocalSessionsTransport` normalization of a local Session inventory into the
  shared `FleetState` consumed by the DOM and spatial fleet surfaces. The source
  boundary merges live Electron-main PTYs with persisted open workspace tabs:
  live PTYs provide runtime activity, while tabs without a process remain
  explicit stopped Session-backed Agents with stable handoff identity. This
  keeps Agent, Team, and Fleet aligned without pretending a stopped
  local process is alive.
- exact harness conversation identity for Electron tabs: assigned Claude IDs,
  bounded/cached Codex rollout discovery with launch-time association for
  parallel agents, and OpenCode's fail-closed pre-turn snapshot followed by a
  post-turn `session list` candidate export whose first user message must carry
  that PTY's collision-resistant launch-agent name. Persisted source IDs drive
  no-spawn relaunch with exact tab/Project/all resume actions; OpenCode resumes
  only through `-s`, never `--continue` or a timing/recency guess. The recovery
  bar first offers the previously-running set after restart, excluding Sessions
  already paused before shutdown. Its existing scope menu retains Agent,
  Project and all-Project recovery; explicit actions preserve exact identity
  and never silently start new conversations
- a pure retained-history projection in
  `packages/core/src/conversation/retained-history.ts` (ENG-016 D71). Codex
  full-turn records and already chain-selected Claude SDK message records
  normalize into address-qualified stable records, typed inert text/tool blocks,
  opaque page cursors and explicit partial/unknown history. Work and output are
  bounded independently of source IO. It has no transport, filesystem, auth,
  clock, markdown parser or execution side effects and is not yet wired to a
  production reader. The existing Electron connected-conversation owner keeps
  Gateway primary-conversation selection, live commands and its flat turn DTO;
  this richer read projection shares its operator/agent vocabulary without
  weakening that authority boundary or replacing AgentActivity status events.
- a source-neutral recent-conversation catalog in Electron main. Replaceable
  Claude Code, Codex, and OpenCode provider adapters plus the Exawatt
  Project-Session adapter normalize exact
  identity, Project ownership, title, handoff text, continuation capability,
  and recency. Exact provider identity reconciles duplicate source records;
  one unambiguous same-harness initial-task match can recover identity-less
  legacy ownership, while ambiguity stays visibly unmapped. Exawatt's ledger
  contributes semantic goals and whole-Session reopening while provider-only
  rows resume their exact conversation. The new-tab composer
  renders native and machine-local cached labels immediately, supports either
  continuation path or a distinct fresh handoff, and never makes model
  availability a condition of local launch. Project scope is resolved once;
  Codex discovery uses its Project-filtered SQLite thread index with a
  metadata-first legacy fallback, actual nested/worktree launch directories
  are retained, concurrent visible-pane reads share a bounded TTL cache, and
  identity-less reconciliation is one-to-one on both sides. Missing labels may
  be augmented asynchronously through an authenticated hosted boundary only
  when the visible Settings preference allows it; excerpts are bounded and
  common credential patterns are redacted locally, Supabase enforces durable per-user hourly/daily
  quota, and the Anthropic credential is never exposed to the desktop renderer
  (decision `0017`)
- harness project suggestions in Electron main
  (`electron/main/projects/harness-project-suggestions.ts`, ENG-046 O1). One
  reader per store (Claude Code's user config and transcript directories,
  Codex's trust table and thread index or rollouts, Antigravity's project
  files and conversation index) yields directory evidence; every directory
  joins through `joinProjectFolder` in `project-resolve.ts`, the same rule
  Browse and Session grouping use, with worktree folding behind one flag. A
  strict filter drops home, Downloads, temporary, Library, missing, unmarked
  and non-git parent folders; rows rank by last activity. Each store answers
  read, missing or unreadable with a named reason, never an empty list for a
  failed read. SQLite stores are read from a private copy
  (`pty/sqlite-snapshot.ts`, BUG-287) because opening a WAL database in place
  writes its `-shm`/`-wal`. `projects:suggestions` answers from one shared
  read for 30 seconds and re-reads on refresh; nothing watches the stores
  (decision `0013`), and nothing becomes a Project until it is opened
- serialized workspace persistence and bounded terminal-history snapshots with
  append journals; steady-state disk work scales with new terminal output and
  compacts without exposing partial state
- an Electron-main Recently-closed ledger that publishes authoritative count
  changes for archive, reopen, and expiry/reap. The renderer subscribes before
  its initial snapshot and treats in-flight close state only as a temporary
  availability overlay, preventing stale hydration and periodic cleanup from
  drifting command enablement
- self-contained Electron packaging and transactional local delivery. Agent
  integration is a machine-local FIFO over the clone's common Git directory:
  each author publishes immutable attempt refs, the head rebases and proves the
  exact tree in its own bootstrapped worktree, and a repository-scoped delivery
  lock covers only the final non-force `master` push. The shared `master`
  checkout is a best-effort mirror, never merge authority. Dogfood is a separate
  superseding consumer outside that lock: queue drain or a ten-minute ceiling
  selects the newest requested integrated SHA, and the build runs from its
  detached immutable snapshot. A separate install-target lock serializes app
  replacement across clones. The expected Exawatt Developer ID Team, secure
  timestamp, hardened runtime, main identifier, nested helpers, and archived
  native code are strict-verified before a same-volume atomic app exchange; the
  previous bundle remains the rollback object until post-swap verification
  succeeds, and the next run can recover any interrupted transaction. The
  running app is never restarted. See
  [`agent-delivery.md`](agent-delivery.md) and decision `0030`;
- public-source publication preserves a committed published prefix and replays
  later source trees through per-commit classification and metadata policy.
  Deterministic rendering/ancestry preflight precedes integration; a reviewed
  recovery can certify and append a current-tree snapshot without rewriting
  public history. Its source/public epoch is verified against the public tree;
  ordinary publication never silently falls back to snapshot recovery.
- one owner for login-shell invocation
  (`electron/main/pty/login-shell.ts`). Running a harness, probing a source,
  reading a model catalog, or scanning resumes all execute the operator's own
  shell, which means executing arbitrary user startup code. The owner holds
  both contracts that were previously re-derived per call site: per-shell login
  argv (tcsh rejects a combined `-l -c`; PowerShell spells it `-Login
-Command`), and the rule that startup files never execute inside a Project —
  the shell starts in an app-owned scratch directory and enters the Project
  only afterwards, so a side effect of the operator's dotfiles cannot land in
  his repository (incident `0006`);
- one owner for every command the app runs unattended
  (`electron/main/unattended-command.ts`, BUG-357). Node's
  `execFile(…, { timeout })` is not a deadline: it signals the one process it
  spawned and then waits for the pipes to close, so a grandchild holding them
  (fish's child, a `git` hook) kept the callback from ever firing, and
  whatever awaited it was held for the rest of the run. The owner starts each
  command in its own process group, answers at the deadline whatever the
  process or its children do, kills the group, and returns one of six
  outcomes (`exited` is the only one that carries output), so a timeout or a
  command that never started cannot be read as an empty answer. `runCommand`
  and `commandOutput` run fixed tools (`git`, `plutil`, `dscl`, `ditto`);
  `runLoginShell` in `pty/login-shell.ts` is the same run planned through
  `planUnattendedLaunch` (decision `0054`); `startCommand` starts the one
  long-lived child (the Codex app-server), which `stopChildProcess` ends by
  group and confirms by its exit. A failed run leaves a `command.failed`
  line in `logs/main.jsonl`, by label, never the command line.
  `unattended-command.ratchet.test.ts` fails on any other main-process file
  that imports `child_process` and on any spawn or exec call that passes
  Node's `timeout`; the SSH tunnel and its remote exec are the two listed
  exceptions. Stopping a Session signals and verifies the PTY root group
  with `kill(-pgid, 0)` without forking. That check covers only members of
  the root group. A job in an independent process group may outlive it.
  A process tree snapshot alone is insufficient proof of ownership for
  signalling another group. This scope is exercised in `process-groups.test.ts`.
- standing main-thread stall instrumentation
  (`electron/main/main-thread-stall-trace.ts`). A beachball is a main process
  not servicing its run loop, and it freezes every window and every IPC reply.
  A sampled heartbeat measures its own lateness, and one wrapper at the single
  trusted-IPC door names the work that was open, or that started and finished,
  inside the blocked window. It records to a bounded, rotated, rate-limited
  local JSONL that rides along in a diagnostics bundle, and a recorder that
  throws makes it stand back for ten minutes, never switch off —
  instrumentation may never become the reason the app is slow. Lateness
  between the system's `suspend` and `resume` is sleep, not a stall, since
  every clock Node exposes on macOS counts through sleep (BUG-223);
- main records failures through an injected `DiagnosticRecorder`.
  `boundDiagnosticRecorder` in `electron/main/diagnostics-log.ts` refills
  fixed minute, hour and day budgets, including after a clock rollback
  (BUG-360). Render errors share a ceiling across their individual budgets.
  The first held event immediately writes `<label>.suppressing`. A trailing
  `<label>.suppressed` line counts the holds through refill or quit.
  Repeated failures are compared after redaction and clipping, and counted
  together even if distinct failures intervene. Rotation keeps two generations.
  An unwritable log holds its newest hundred lines in memory, retries every
  thirty seconds, and writes `diagnostics.log-recovered` after draining them.
  `diagnosticsLogHealth` exposes this backlog in process without a file path.
- one egress for those logs: the diagnostics bundle
  (`electron/main/diagnostics-report.ts`) is the only artifact that carries
  them off the machine, and it replaces every id Exawatt derives from a
  server (`source-…`, `remote-…`, unkeyed digests a guessed alias recomputes)
  with an HMAC under a per-install key, or withholds them when the key cannot
  be read (`electron/main/diagnostics-pseudonyms.ts`, BUG-244);
- one owner for process-death recovery
  (`electron/main/process-recovery.ts`). Everything main depends on can be
  killed underneath it (incident `0028`: a stray machine-wide `pkill` took
  every Chromium helper on the machine). Every renderer, helper and
  renderer-server death is recorded to `logs/main.jsonl` with Chromium's
  reason and exit code, bounded per event family so one crash loop cannot
  silence another (a dropped stretch leaves one `<family>.suppressed` line
  with its count); the app-level death listeners live in
  `watchProcessDeaths` (`main-diagnostics.ts`) and the per-window one in
  `window.ts`. A helper our own code stopped is not a death: the renderer
  server's owner records a stop it asked for once, as
  `renderer-server.stopped`, and tells the watcher to leave Chromium's
  `abnormal-exit` for it (Next exits 143 on SIGTERM) off the record and out
  of `app_crashed`. A dead renderer reloads itself, unless a navigation already in
  flight will land on a new renderer by itself; a dead renderer server
  restarts on its own port, and a restart that dies or hangs while starting
  is killed (freeing the port) and retried; automatic attempts are budgeted
  per minute, past which the operator is asked once, Reload Window or Quit,
  for the renderer and the server alike; a prompt that could not be shown is
  not an answer, so it resets no budget and is asked again after the budget
  window (BUG-355). Nothing restarts while shutdown owns
  the processes, and a shutdown that returns to idle (a cancelled quit)
  brings back whatever died meanwhile (BUG-241). A hung renderer (alive, not answering input) asks the operator
  to wait or reload, withdraws the question if the page recovers, and on
  reload ends the stuck renderer so the same recovery brings it back; the
  page's uncaught errors and unhandled rejections reach `logs/main.jsonl`
  through the render-error channel, bounded on both sides (BUG-129). View ▸
  Reload targets the focused window, not the focused web contents a crashed
  renderer can never be;
- deep terminal fundamentals and opt-in native attention notifications;
  immediate measured startup feedback backed by real bootstrap milestones,
  deferred command-module loading, warm renderer prestart, and bounded renderer
  cache retention;
  system-browser OAuth is coordinated by Electron main, which owns the PKCE
  verifier and code exchange, performs auth HTTP through Electron's native
  Chromium-backed `net.fetch`, and persists the completed session into the
  local renderer's canonical Supabase cookie jar; the sandboxed renderer
  receives only a completion signal through trusted preload IPC. A bounded,
  redacted JSONL lifecycle log under the app's machine-local data directory
  records auth phases, request shape, response status/timing, cookie mutation
  counts, and nested transport errors without codes, tokens, request bodies, or
  header values (decision `0014`)
- distribution-gated desktop identity and updates: community packaging uses
  `Exawatt Community` / `ai.exawatt.community`, an isolated state/cache
  namespace, no protocol registration, and no update-feed metadata or product
  update IPC. An official overlay may supply the Exawatt identity, protocol,
  icon, feed, and optional grouped update capability. Developer-ID signing,
  Apple notarization, private source-linked GitHub
  Releases, public Supabase Storage update artifacts, and explicit
  `electron-updater` restart with live-session impact. One scheduler checks
  the feed every four hours, catches up on wake and retries failed checks
  with backoff. A restart remains bound to the version the operator chose
  through confirmation, staging and install. A later download requires a
  new choice. Restart to Update
  hands the download to Squirrel.Mac and waits for it to accept the bundle
  before any Session stops (BUG-286); a refusal is the update-failed notice
  with Squirrel's reason, and an install that still fails after shutdown
  relaunches the current version and reports the reason on that launch.
- app lifecycle owner (BUG-260, BUG-285, BUG-286, 2026-10-18):
  `ShutdownCoordinator` (`electron/main/shutdown-coordinator.ts`) is the one
  owner of the app going away: quit, operator restart, Restart to Update and
  the relaunch that recovers a failed install. Its phases run in one order:
  confirm, stage the update (update only), refuse new Sessions and let
  starting ones settle, save the layout and the operator's held state, stop
  Sessions, close services, hand off. Every wait goes through one policy
  table (`SHUTDOWN_WAITS`): named on screen once it outlasts its threshold,
  ended at its deadline, cancellable while nothing has stopped; a closing
  step past its deadline is recorded and skipped, never waited on. The phase
  order is a script with no handle on any step: it names a step, which runs
  inside that step's wait (`STEP_WAITS`) with an `AbortSignal` that aborts
  when the wait is cancelled or times out, so no step is awaited outside a
  wait or keeps working behind one that ended (BUG-303). A shutdown that
  leaves the app open says why once, in `logs/main.jsonl`
  (`shutdown.stopped`) and on the published status (`ShutdownStatus.stopped`:
  declined, cancelled, could not ask, update refused, timed out, failed),
  which the notice lane shows for the endings the operator did not choose; a
  confirmation that could not be asked is never a decline. A confirmation
  can be withdrawn from the notice or replaced by asking to quit again after
  the presentation deadline, even when Electron never answers. Neither
  confirmation imposes a time limit on the operator. The Sessions a checkpoint
  parked stay parked only for that attempt, and a late Session list cannot
  commit a cancelled checkpoint. When the workspace unmounts before a
  checkpoint is submitted, the unmount flush saves the current layout
  (BUG-355). Without an owning renderer, main
  refreshes identities in one serialized layout transaction. The run
  record (`run-state.ts`) is the one record of how the app went away: the
  clean exit's intent, the held state a restart or update saved, and a
  failed install's reason. Recording an install failure has its own deadline
  so a stalled write cannot prevent the current version from reopening.
  Held state is what the layout cannot carry: any
  window answers the owner's request from registered holders
  (`src/lib/app-lifecycle/held-state.ts`: the run's `exawatt:` session
  storage such as the Fleet camera, and an unsent feedback report), and the
  next launch hands it back once, in the bridge's layout effect, before any
  later surface's effects run; restoring is entry by entry and never throws,
  each failure reported to `logs/main.jsonl` (BUG-303). Squirrel staging is
  one operation per check (`updater-staging.ts`): a retry joins it, and a
  late acceptance returns the notice to Restart to Update.
  Notices are dismissed in one persisted record
  (`notice-dismissals.ts`) keyed by notice identity and version
  (`src/lib/notices/notice-identity.ts`), so a reload, a new window or
  returning to the app never re-shows a dismissed notice.
  Electron 43 includes the macOS 26 Squirrel.Mac helper-activation fix;
  signed `v0.1.2` to `v0.1.3` update and automatic relaunch are verified
- roadmap lens (ENG-017): a Team-altitude rail rendering each Project's
  repo-canonical roadmap through the convention-v2 `@exawatt/core` parser and
  pure `@exawatt/ui-model` view. Electron main owns validated read/watch/git-
  activity IPC plus declared-only sequence/state transactions: parser-validated
  targets, real-path containment, per-file serialization, compare/refuse,
  atomic replacement, a named policy seam, guarded undo, and no git operation
  (decision `0035`). Roadmap-derived ATTENTION is a separate, fleet-wide
  producer (BUG-026): every open Project's roadmap is read and watched by one
  owner, blocked Sessions are linked without per-Session git, and the result
  joins PTY attention through a merge where each source declares whether it
  covers the whole fleet. Landings (S16, 2026-10-05): main also reads the
  Project repository's delivery queue (ENG-022 state under the common Git
  directory: the newest tickets and the metrics tail, never writing) on the
  same activity read, and the ui-model matches each ticket to the item its
  first commit subject names; an unreadable queue is `unavailable` and
  renders nothing, never an empty queue. The Demo tenant feeds the same lens
  input from its tick's landings through the injected-source seam the Demo
  roadmap text already uses (ENG-027 W14, 2026-10-05), never from a repository
- ENG-029 B3 Team dock and Chatter (2026-10-15): Team's right-hand dock is a
  tabbed container (Roadmap, Chatter; one panel at a time, last tab
  remembered, ⌘B for the dock). Chatter reads and sends agent messages only
  through the renderer `BusClient` seam (`src/lib/bus/`): a Live client over
  the preload's `bus` namespace that reports `unavailable` (never an empty
  list) when the namespace is absent, and a Demo client that stamps Voltaic's
  authored chatter on the shell clock and refuses to send. Unread is the
  operator's forward-only reading position per Project, shared by every
  surface that counts it (the tab badge, Fleet's selected Agent).
- ENG-021 E1 Session-context inference: operator-submission-triggered evidence,
  authenticated server-owned structured labeling, durable last-good failure
  behavior, immediate correction, a repository gold corpus, and a reusable
  authenticated product-feedback intake with private optional screenshots
- ENG-035 operator-statistics foundation: a pure source-neutral Run/day/rank
  kernel, conservative Claude Code and Codex Consumption projection from the
  shared incremental main-process scanner, strict aggregate-only payload
  parser, preference-gated Electron-main scan IPC, durable consent/sync state,
  authenticated idempotent sync/disable/status API, and RLS-backed Supabase
  aggregate schema with enabled-only anonymous leaderboard/profile/Run
  projections
- ENG-038 provider plan-account read (slice 1, custody superseded by slice 3
  on 2026-10-04): an Electron-main sibling of the local Consumption scanner
  that reads Claude plan windows from the vendor's account, merges them into
  the live snapshot as reported plan-level capacity behind the same IPC seam,
  and carries a default-on own-account privacy switch. Slice 1 read Claude
  Code's Keychain credential and sent it to the usage endpoint through
  Electron's Chromium transport, gated by the distribution declaration
  `ownAccount.claudePlanUsage` (ENG-030 OS4, BUG-060). Slice 3 deleted all of
  that: the read now runs the operator's own `claude -p "/usage"` and parses
  its report, so Exawatt holds no credential, makes no request, and no
  distribution gate applies.
- ENG-038 slice 2 and ENG-008 E15 (2026-09-29): plan-account reads are one
  vendor-neutral `PlanAccountService` (throttled read, last-known state,
  bounded pace history, off switch) with a per-vendor reader, and the
  composite merges a list of them. Claude read its credentialed endpoint
  (until slice 3, which moved it to its own `/usage`); Codex reads
  `account/rateLimits/read` from its own app-server under its own sign-in
  (source-owned custody, no distribution grant), which adds
  banked resets, the prepaid credit balance, and windows fresher than the
  rollout logs. The composite skips an account whose harness left no local
  files and derives one pace per bucket from the merged history. The renderer
  projects every source through one `usageOverview` (accounts, meters,
  forecasts, the run-out headline, and the window that bites first), which
  the Usage page, the chrome meter, and the scenario workbench all render;
  named scenarios travel the production live builder so tests, screenshots,
  and the burn-forward simulator exercise the real path.
- ENG-008 E17 (2026-10-05): the plan-window forecast and its wall-clock
  phrasing live in `@exawatt/core` (`plan-forecast.ts`) so Electron main can
  decide usage alerts (`usage-alerts.ts`, pure; `UsageAlertService`, main)
  from the same derivation the page renders. Account services gain an
  optional `spendReset`, surfaced as `consumption:use-reset`.
- ENG-038 slice 4 and ENG-008 E16 (2026-10-05): the Google account, read from
  Antigravity's own `agy -p "/usage" --output-format json` through the same
  service and a shared login-shell runner (`harness-command-run.ts`, which the
  Claude read now uses too). It is the first account with no local ledger, so
  the contract gains `PlanAccountSourceId` (a ledgered `ConsumptionSourceId`
  or the ledgerless `antigravity`); plan windows, observations and account
  state widen to it while samples, Sessions and the scanner stay keyed by the
  ledger registry. The service states Antigravity's presence (`installed()`)
  because the corpus cannot, and the composite neither asks nor carries the
  account where it is absent. `usageOverview` gains the burn line: raw tokens
  per minute and modelled dollars per hour over the trailing ten minutes, per
  ledgered account, as a projection of the samples the cards count; the page
  prints "not read" in place of a zero while a live pull is pending or the
  engine is stopped.

Implemented:

- deterministic local Session rehydration (ENG-018): durable logical identity,
  a main-owned atomic provider-identity index, crash-safe bounded journaled
  terminal history, two-commit quit/update shutdown, conservative one-to-one
  repair for legacy identity-less Sessions, and explicit exact-provider resume
  without a detached runtime

Partial:

- source/harness abstraction beyond OpenClaw/mock
- architecture overview as a living map
- Fleet Operations Board extraction into a standalone package

Planned:

- Initiative model
- scoped Decision model
- Context Signals
- Consumption and spend controls
- provider-reported activity, security posture, and assurance normalization
  across Agent Sources
- managed Workspace policy ceilings and Exawatt-enforced action mediation
- secrets/configuration strategy
- Exawatt-managed placement and later explicit clone/move workflows (ENG-033);
  no paid-cloud implementation is active
- multi-source fleet aggregation
- exact live Run lifecycle adapters beyond the conservative timestamped
  Consumption projection, and additional public identity providers beyond the
  GitHub-seeded V1 boundary
- Intel/universal desktop artifacts when supported-customer evidence requires
  them; the initial signed channel targets arm64

## Architecture Map

`/architecture` is rendered from `src/lib/architecture/manifest.ts`. Keep that manifest in sync with this document and the roadmap.

## Documentation Contract

See `AGENTS.md`. Product, architecture, roadmap, and decision docs are live system state and must be updated with relevant changes.

### Session model reconfiguration (ENG-016 FIX-016)

The renderer's shared Session model menu consumes injected catalog and command
ports; Demo Mode supplies fixture choices without a PTY path. Electron's trusted
`pty:change-model` boundary validates model/effort against the source catalog,
rechecks activity after discovery and serializes changes per runtime. The PTY
manager waits for the old exit event before creating a replacement with the
same provider and durable Session identity and original permission policy.
It never writes a slash command into unknown terminal input. Launch choices
persist with the Session layout and remain explicitly distinct from observed
native configuration. Initial support is local Claude Code and Codex.

### Shared Session operations and recoverable storage (ENG-016)

FIX-017–019 and BUG-125 strengthen existing source and lifecycle boundaries.
Command offers share distribution capabilities, contextual availability and
reasons. Palette opening selection prioritizes Session/Project context and
preserves deliberate selection across asynchronous results; a Workspace switch
is never an incidental empty-query default.

Clone's exact source identity owns local context gathering. The current slice
reads only owned local Claude Code and Codex native conversations, structurally
filtered to user/assistant prose within a 16,000-character handoff bound. Native
reasoning and tool records are excluded. Unsupported, unavailable or corrupt
native context fails explicitly before launch; raw terminal output cannot be a
fallback because it may contain tool results, reasoning or credentials. The
existing target selection creates a fresh Session without a provider resume ID,
extra confirmation or a new hosted summarization step. Future sources must
provide the same source-owned context capability rather than terminal scraping.

`pty.pauseSessions` coordinates exact local non-shell targets. The renderer
requests confirmation for activity with default Cancel; main revalidates the
bound identities and activity before stopping processes. Tabs, history and
provider identities survive for the existing exact-resume path. Sources without
this lifecycle capability remain explicitly unavailable. Demo uses the shared
interaction through its own data/command ports.

JSON persistence converges on one absence/corruption/validity boundary. A corrupt
read preserves evidence and installs a durable write interlock before later
mutations. Quarantine cannot look like fresh-install absence on restart.
`workspace.storageRecovery`, `retryRecovery` and `revealRecovery` expose a
repair-and-retry path; no destructive reset is added. Successful validation of a
repaired file clears protection. Diagnostics never emit stored values. These
contracts remain active-build until the integration log records verification
and delivery; they do not imply new remote lifecycle support.

State Exawatt rebuilds from transcripts and live reads (Session resume links,
Claude plan history, the usage scan) reads through `readPersistedState` in
`electron/main/persisted-state-file.ts`, on `readConfigFile` (BUG-247). A
damaged file is set aside with its bytes as above, but no interlock follows:
the store starts fresh, since nothing would lift one. A file that is there and
cannot be read is never written over: changes stay in memory, the read is
retried on the next access and merged over the file once it succeeds, the
first failure is logged, and one that survives a retry raises a notification
that reveals the file. The usage scan refuses to publish operator stats while
its history is unreadable.

The usage scan's saved state accepts exactly the sources declared in core's
`CONSUMPTION_SOURCE_HARNESS`, the one registry of usage-reporting harnesses;
no validator or harness lookup keeps its own list (BUG-249). Its meta records
`repairVersion`: a state saved before a one-time repair owes it, and the
repair (re-reading named sources' files from byte 0) is retired only by a
completed pass.

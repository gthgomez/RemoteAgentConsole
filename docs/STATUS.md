# Status

## Explicit agent delivery

Session files now use locally published snapshots. The phone cannot register a PC path.
The host checks session ownership and file integrity before download. HTML stays download-only.
Antigravity startup also checks for disconnects while reading controls.

## Mobile transcript and session files

Files opens the existing session inspector and refreshes the registered file list.
PC references in messages are labeled without requesting a file or rendering remote images.
Jump to latest sits beside usage, outside the reading area.

Eleven local Chromium tests passed, including a PNG preview and byte-for-byte download,
missing-file handling and enlarged mobile text. Web lint, type checking and build passed.
No live file registration, host activation or physical phone test was performed.

## Effort picker and narrow composer

When a session inherits effort, the slider stays neutral until the user selects a level.
Unranked variants remain separate buttons. Narrow composers put behavior and permissions
below the model when both controls are present.

Local verification passed the workspace checks, production build, session controls and
responsive Chromium tests. Fixture screenshots at 320, 360, 412, 768 and 1280 CSS pixels
showed no horizontal picker overflow after the fix. Installed phone behavior remains unverified.

## Paired device settings candidate (20 December 2026)

Confirmation now includes the device ID and refresh waits for revocation.
The local candidate adds authenticated paired-device listing and selective
revocation to Settings using the existing host routes. It shows status,
last-seen and paired times, and the full stable device ID so devices with the
same display name remain distinguishable. The browser fixture revoked only
the selected disposable device and showed the updated state after refresh.

Draft PR CI exposed a narrow-screen regression: the added Settings section
pushed Updates out of the initial viewport. Paired devices now follows Updates.
The focused 320px responsive check passed locally. Pairing fixture route
registration is awaited before navigation after a local startup race; the
pairing suite passed 3/3 after that repair.

On Windows, the SDK and web typechecks, `pnpm verify` (including 145 host
tests), `pnpm build`, pairing browser tests (3/3), and fake-ACP host/workflow
browser tests (10/10) passed. The latter suite first timed out waiting for its
fixture web server before any test ran; one bounded retry passed. A separate
source review found and then cleared the duplicate-name ambiguity. These
checks do not identify the installed host or mobile build. No physical phone
was attached for qualification, and real runtime operation remains open.

## Antigravity default mode

New Antigravity sessions started from Fieldwork switch from the CLI's `default` ACP mode to
`auto` when the runtime advertises it. Resumed sessions and other runtimes keep their existing
modes. If the runtime does not confirm `auto`, startup closes the session and frees its slot.

## Windows qualification

Remote branch parsing runs separately from the real Git integration test.
The latter has a 30-second fixture budget for repository setup and all three
inspections. Production command deadlines are unchanged.

## Retry and cancellation behavior

Local terminal events require the same running turn and session.
Repeated permission IDs cannot reopen a settled approval. Explicit
turn cancellation expires outstanding requests without a failure push.
The recorded cancellation stays in conversation history.
The native bridge discards delayed completions from settled turns and
records only the first approval outcome, even during response delivery.

## Result receipts

Session details separates a recorded turn ending from agent claims, review
and revision evidence. Public GitHub comparison sends the displayed project
repository, PR number, full commit ID and browser origin (including a
private hostname where applicable) to GitHub only on explicit request.
No browser credentials are sent. The view matches the PR head or merged SHA
and reports check runs and latest deployment status for that exact revision.
It cannot establish branch protection, private checks or the running release.
Registered small text files and PNG or JPEG screenshots can be previewed
after an authenticated download and comparison to the stored digest.

## Cross-harness continuation

Choose a different local harness for the same project, then open Queue or
schedule and Continue from another harness. Assemble a summary and review
the new destination, permission settings and exact prompt. Project files
are references only. The source transcript, credentials and permission
records are never imported. Manually entered text needs human review.
Closing the launcher discards unqueued handoff notes. An uncertain queue
receipt requires checking mission history before further submissions.

## Phone launcher

The launcher offers editable dictation only with on-device recognition.
Typed input remains available. A preview requires an explicit insert and
a separate launch. Installed PWA shortcuts open the new or resume sheet.
The project picker can bookmark the current project. Up to ten task texts
per project can be reused in one tab without copying permissions or schedules.

## Host and harness health

Expand the dashboard health section to measure host CPU, RAM and storage
on the vault volume. Measurements are shared for five seconds. The panel
adds no background polling. GPU load is unknown. The dashboard compares
adapter features and versions on successive reads while open. Sign-in,
availability and versions reflect the supervisor startup probe. Connected
counts reflect attached local sessions at request time.

## Model discovery and selection

The model picker compares active ACP choices with help-gated Antigravity,
OpenCode standalone and Command Code interactive listings. Account identity
is unknown, so the host discards completed CLI snapshots. A listed ID gives
no assurance of access. Codex refreshes its native list on demand after five
minutes or a settings event. Selection reads session controls again after a
write. Runtime settings and next-turn requests do not prove which model served a turn.

Favorites, recents and preferences are scoped to a session in this browser.
Remember selection offers explicit restoration. Pin model holds manual sends
on a mismatch until the user restores the model or changes the preference.
Scheduled tasks keep their own reviewed settings.

## Device inbox and private alerts

Paired devices on the SQLite host receive new local approvals, turn failures and
finished turns in Inbox and notifications. The inbox shows up to 200 recent
events with pending requests first. The host expires stale approvals on restart
and removes settled items older than 30 days at startup. It does not replay old
sessions into the inbox. Approval responses still require authenticated review.

Push is off until enabled on the device. On the secure PWA origin, grant browser
permission, select Enable push and use Send test notification. Chrome, Firefox
and Safari push routes are restricted to recognized service endpoints. Delivery
uses the browser provider over the internet. Only an opaque notice ID goes in the
encrypted payload. A tap opens Fieldwork and resolves the item on the paired
connection. Host acceptance, browser display reports, opens and permission
resolution are distinct. A closed app may leave display evidence unknown.
The host cannot report its own outage. Browser support, private connectivity
and operating-system background restrictions affect delivery.

Completed-turn push is optional. Quiet hours and project or session mutes affect
push only. Turn off push before changing hosts. Unpairing deletes the device’s
alert records and subscription. Browser permission remains under browser control.
Treat the local database and its backups as private, including push keys and
subscription data. No physical delivery or production activation is implied.

## Local mission queue

Use New session, select a local harness and project, enter a task and expand Queue
or schedule. Choose a new session or an existing session with settings readback.
Review execution, optional exact model ID and schedule before adding work. New
queued Codex sessions default to read only. Other harnesses follow their local
settings. No background cloud launch. Provider usage may apply.

The host stores one-time UTC instants and the originating time zone. The browser
uses the first occurrence of an ambiguous local time and rejects nonexistent
times. A missed schedule pauses after one minute unless run-late was selected.
Already waiting work stays queued for capacity or a verified dependency. Open
Missions and queue on the originating device to review order, pause, edit,
cancel, see checkpoints and open the session. Editing saves a paused request.
For accepted work use the existing turn cancellation in that session.

The host checks the device, project mapping and current settings at dispatch.
Queued missions wait behind active turns in the same project. Follow-ups bind to
the reviewed configuration revision. A reconnect that changes the revision
requires a new decision. Starting work without a settled receipt is marked
interrupted after restart. Inspect history before creating any replacement.
Turn completion goes to review. Only explicit user verification releases a
dependent mission. An older host ignores this additive SQLite table. Pause or
cancel future work before rollback, as it may become eligible on upgrade.
The queue does not coordinate external writers or other checkouts, and the
launcher currently queues text only.

## Local slots

Expand the local slot count to see admission limits and release the oldest eligible
idle Codex connection. Fieldwork checks native identity, activity, open event streams,
pending uploads, settings changes, approvals and uncertain turns before closing.
The release button also skips drafts and pending sends visible on this browser.
An offline device's unsent text is invisible to the host and stays on that device.
Reconnect from Resume session with the same native conversation before sending.

Automatic release defaults off. Set RAC_IDLE_GRACE_MINUTES to an integer from 1
through 1440 to allow one release per 30-second sweep after completed work and
the configured idle period. Set it to 0 or unset it to disable. Apply changes
at the next planned host restart after draining. Keep it off for workflows with
offline drafts. Release preserves the transcript and native ID. Native retention
and availability still depend on the harness.

## Session activity

The dashboard and session navigator offer Needs you, Working, Completed, Failed,
Unread and All views. Completed includes an idle session whose last recorded outcome
is a completed turn. Mission verification remains separate. Recent outcome and pending
decision counts come from the retained event stream and current pending permissions.
Opening a session marks observed activity read on this browser. New installations
baseline old results while keeping unresolved decisions visible. Supported browsers
badge pending approvals on a successful refresh. Closed-app push remains unqualified.

## Model availability

The picker compares the active session with a separate CLI observation when supported.
Antigravity uses `agy models` without sending a prompt. A listed model becomes selectable
only when the session advertises it. Reopening the picker, reconnecting or checking manually
requests a new CLI observation. The host shares pending requests and backs off on failure.
No successful account list is cached on the host because the command supplies no stable
account identity. Other runtimes continue to use session controls.

## Session capacity

New local sessions publish their first event after the runtime accepts the connection.
A full supervisor returns a replayable 503 without adding a failed conversation or
dispatching the initial prompt. Actual startup errors still appear in history. Retry
with a new request ID after freeing a slot. The default four slots cover starts and active
turns, including approval waits. Idle connections use no execution slots.
Direct prompts and queued follow-ups share the limit. The legacy variable below
sets the active ceiling. Separate safeguards cap connected plus starting local
runtimes at 12 and require 2.5 GiB free plus 512 MiB per pending or proposed
start when expanding beyond the ceiling. These are admission safeguards.
Native workload sizing and physical device qualification remain open.

For isolated host testing, set `RAC_MAX_OPEN_SESSIONS` to an integer from 1 through 12.
`RAC_ADMISSION_MODE` defaults to `fixed`. Opt into `adaptive` to start with at most two
slots. Before each start, adaptive admission budgets 512 MiB per starting
connection above a 2.5 GiB reserve. This estimate cannot guarantee Windows
commit headroom. Every five seconds the supervisor samples CPU and free physical memory.
Three samples at 80% CPU or above, or below 2 GiB free, pause new connections.
Less than 1 GiB free pauses immediately. Missing periodic readings cap admission
at two. A missing live memory reading at startup limits admission to one.
Six consecutive samples at or below 65% CPU with at least 2.5 GiB free restore
one slot. These experimental thresholds need workload qualification. Existing
connections drain naturally. Remove both variables for the next planned start
to restore fixed admission. Never restart an active host to change a limit.

## Session inspection panels

Usage and Session details use the existing session presentation and a shared mobile sheet header.
Usage keeps context and account limits above token details, groups Antigravity windows, and offers
per-harness account and local activity views. Session details exposes recorded runtime configuration,
device-local organization, export and links to failed tool calls in the loaded transcript.
The current host and Galaxy touch behavior require release-specific verification.

## Aurora Frontier Classic

Fieldwork uses the Aurora Frontier Classic mountain emblem and light and dark palettes for
startup, pairing, sessions, the agent and project pickers, global settings, and session
navigation. Agent and session marks keep their harness accents. The installer keeps the same
manifest identity. Its versioned icon URLs include a separate opaque maskable icon. The service
worker cache version includes the bytes of every manifest icon.

Task configuration follows the selected agent. Conversations and session-local controls follow
the session snapshot, including local and Cloud Command Code. A session without a known identity
uses the existing neutral appearance while its snapshot loads. Global navigation and the
workspace each resolve appearance independently. Native dialogs and popovers retain the theme of
their DOM ancestors. System, custom and reduced-motion preferences use the existing resolver.

The SVG master and the 192px and 512px rasters come from the supplied Aurora Frontier Classic
v2 emblem. The maskable raster centers a 340px copy on an opaque 512px midnight-navy canvas so
the stars and mountain facets fit inside the safe circle.

The browser and service worker suites use isolated fixtures. Installed icon refresh timing on an
existing physical device needs separate qualification. Roll back the source, manifest, icons and
worker together. A prior shell can then take over through the normal service worker update while
keeping the manifest identity and browser-local state.

## Native usage monitor

The composer and dashboard expose Fieldwork usage views. The host records runtime context and token observations alongside the existing session event log and reads account allowances through the Codex app server and Antigravity’s version-gated quota command. See the [installed compatibility and evidence matrix](usage-compatibility.md) for per-harness coverage and qualification limits.

## Task-first Cloud launch

The New session launcher accepts a task alongside its project and execution target. Command
Code Cloud shows the approved GitHub repository and a remotely verified branch before
submission. Saving a draft preserves the task without dispatching it. Settings includes
Command Code Cloud diagnostics with separate controller, sign-in, GitHub access, plan, and
capacity states. The controller can inspect local sign-in and Git refs. Provider entitlements
and usage can remain unconfirmed until the provider reports them.

Initial Cloud requests retain a durable session receipt. Retrying an ambiguous request checks
that receipt. A recovered run can be linked to its unresolved Fieldwork session after the
operator identifies it in the Cloud inventory. Fieldwork checks approval and the remote
branch tip before submission. The tip is the host's last GitHub observation. Command Code
controls which revision the run actually executes.

Command Code, OpenCode, Codex, and Antigravity share Fieldwork's controls and status language.
Each has an appearance and activity treatment. The existing reduced-motion setting and the
browser motion preference control activity animation. An in-progress conversation can display
retained content while the host reconnects.

## Codex resume ownership

Resume session keeps conversations visible when Codex reports an active owner or the Windows
writer-lock check confirms one. The picker explains why the chat is unavailable, and Refresh list
rechecks it after release. A competing owner discovered during resume returns an ownership
conflict and leaves the dashboard clear of failed placeholder records for that conflict. The
native-session inventory sends the unavailable rows only to clients that request them.

## Simpler settings

Settings opens with color scheme and reduced motion controls. Reset appearance restores the
recommended defaults. Previously saved theme, activity detail and timing preferences take effect
until reset. The launcher remembers the last successful local agent and project selection.
Installed revision and recovery status are available under Updates.

## Operational independence

The supervisor's optional owner maintenance page serves a distinct loopback endpoint. It uses a
locally enrolled credential, binds approvals to the exact staged manifest and request, and
supports scheduling, cancellation before claim, and explicit retries after rollback. Releases
seal the executable source, PWA and installed dependencies. The worker validates the seal
before touching production. Normal update progress still appears in Updates and Recovery.

SQLite startup rejects hard-linked database, sidecar and ownership files. Engineering audit
exports are separate from conversation exports. Their redacted preview distinguishes recorded
tool outcomes and permission events from independent verification, which requires separate evidence.

See the [owner maintenance runbook](runbooks/fieldwork-windows.md#independent-owner-maintenance).

## Production launch isolation

The host rejects managed launch settings inherited by an ordinary development or test process.
The Windows launcher opts in explicitly, derives the database from the selected data directory
and validates a managed directory against its installation, port and staged release before
creating logs or opening SQLite. Readiness publication refuses to replace another record.

Native agents and the Cloud controller receive a scoped child environment. The independent
supervisor and release validation start from clean Fieldwork settings. The browser fixture host
uses only the fake runtime and dedicated fixture variables. The install root remains available
to managed agents for the existing update-request workflow.

The [Windows runbook](runbooks/fieldwork-windows.md#stale-readiness-with-a-live-listener) covers
maintenance when an old listener remains live after losing its readiness record.

## Quiet Precision

The dashboard groups sessions by attention, activity, pin and recency. A session appears once in
the main view. Search, filters and archives share the same implementation with the conversation
sidebar. Names, pins and archives remain local to the browser. Unknown connection and Cloud
delivery states are shown explicitly.

New session chooses an agent, approved project and execution location. Resume session opens an
existing Fieldwork record or attaches a selected native or Cloud conversation. Reattaching a
mapped local conversation reuses its Fieldwork record and retained transcript. It does not
synchronize external CLI turns written after Fieldwork detached. Setting changes remain scoped
to the current native attachment.

New Codex sessions start directly. Fieldwork requests workspace write and on-request approvals,
and Codex supplies the approval reviewer. The chat shows the effective permissions and offers
supported modes while the session is idle. An existing Codex conversation reattaches read-only
unless a client explicitly supplies another policy.
The application keeps paid Cloud submission separate from creating a draft.

Settings groups themes, animation, agent availability, browser-local defaults, authorized
projects, connection, device management guidance, and managed update status. The Adaptive
Liquid effort-first picker remains in the composer. Production activation and physical device
acceptance are separate from repository integration.

## Adaptive Liquid candidate

The composer opens a capability-driven effort picker first. Select the model name to open the searchable catalog. The picker supports touch and keyboard input and follows Fieldwork and system motion settings. The host checks a configuration revision before accepting a settings change or new prompt from a client that advertises revision support. Codex uses its paginated model catalog and keeps model and effort consistent when applying Default or Plan. Agent behavior, effective permissions, and the ACP runtimes' native modes retain their own semantics.

Conversation search opens on demand. Response copy uses the original Markdown, with stable inline feedback. Tool rows show retained operations and status, including bounded workspace filenames and recognized Codex commands where available. The inspector places the current configuration and recorded outcomes above technical details. Raw tool output remains outside the activity record. See the [operator guide](runbooks/fieldwork-windows.md#session-controls).

ROG-14 production was observed serving managed revision `7a9ede73afddadd8526cd4670d36dc4dae02a6e1` during this campaign. Adaptive Liquid requires a separately authorized activation. Android Lab reported no enabled owner enrollment for the physical phone.

## Adaptive Workspace

The session page offers a collapsible navigation rail on desktop and a session drawer on phones. The optional inspector contains recorded runtime details, session organization, and local transcript export. Names, pins, and archiving are browser preferences. Active and attention-needed sessions remain visible in the recent view while the host is reachable.

Completed responses expose a one-action copy of retained Markdown. Fieldwork joins fragments with the same native message identity and keeps tool rows in chronological position. Imported responses with an unknown terminal outcome and interrupted responses have distinct copy labels. AI review opens a selectable, locally generated preview with best-effort redaction. Standard exports offer Markdown, plain text, and versioned JSON.

Elapsed time and active-tool motion are enabled when unset. Message timestamps, tool durations, and balanced activity detail are the starting preferences. Previously saved choices stay in effect. See the [Adaptive Workspace guide](runbooks/fieldwork-windows.md#adaptive-workspace).

The inspector uses recorded activity and available runtime capabilities. Native raw command arguments, unrestricted logs, independently verified Git changes, and historical model or permission snapshots remain unavailable. Worktree provisioning remains tracked separately in [PR #11](https://github.com/gthgomez/RemoteAgentConsole/pull/11).

## Autonomy candidate

The host verifies native Codex execution settings on thread start and resume. For sessions that support native settings updates, the execution-mode menu can change Codex presets while the thread is idle. The host waits for a matching settings notification before displaying the change or accepting a prompt under an uncertain policy. The composer exposes
advertised Command Code and OpenCode modes and considers Codex collaboration choices requested until
the next native turn accepts them. The host rejects stale mode selections while preserving individual
approval decisions. Local and Cloud prompt retries use saved request identities to check receipts.

The versioned Windows path stages exact Git revisions independently of development. The independent
supervisor records requests and authorization, validates candidates with isolated state, drains the
current host, and journals backup, activation, and recovery. The [Windows runbook](runbooks/fieldwork-windows.md#versioned-installation-and-recovery)
covers operation and the local recovery command. The initial managed installation used
revision `4810edfd0b311e8499b04956882000fbfc5dd753`.

The separate offline adoption command preserves the selected e96361b database and project allowlist
in a SQLite backup before any managed startup. A Windows disposable fixture exercised rejection
of live source evidence, exact source-file preservation, retained session and device records, and
recovery of a partially installed copy behind activation hold. Rejected held startup records a
blocked import, stops the identified managed listener, and lets the original reclaim its port.
The supervisor retries a transient loopback probe once while the same process and readiness record
are current. An unexpected HTTP response, content digest, or owner still fails validation.
On Windows the supervisor checks the launcher's exit independently of inherited pipe handles,
then verifies the host readiness and activation hold.
Managed adoption was observed on ROG-14. The private route served the new release and enforced the paired-device boundary. Physical acceptance remains separate.

## Fieldwork Windows candidate

The [Windows runbook](runbooks/fieldwork-windows.md) covers the supported installable PWA, local startup, pairing and recovery. The [architecture decision](decisions/fieldwork-windows.md) records the choice to use the existing Node host with native Codex app-server, Command Code ACP and OpenCode ACP.

The local Windows qualification used Codex 0.173.0, Command Code 1.92.0 and OpenCode 2.4.4. Each completed a real streaming file-edit task against an isolated project and a follow-up in the same conversation. The resulting files were checked separately from the agents' responses. Interruption was exercised on all three. Native listing and resumption were exercised, including replayed conversation messages for both ACP agents. Command Code and OpenCode exercised real one-time approvals. Live Codex approval remains unexercised.

The PWA shows runtime identity, project and session state, native session selection, persistent drafts and rendered Markdown. Follow CLI maps supported theme settings. Fieldwork exposes the selected model, supported effort levels, and native slash commands beside the composer. Model and effort changes were applied and restored on the installed Windows versions of all three runtimes. The live command probe completed Codex `/compact`, Command Code `/acp`, and OpenCode `/compact`. The owner exercised all three runtimes in Galaxy Chrome. Structured file diffs, Android standalone installation, and cellular acceptance remain open.

The activity update keeps assistant output before and after tool calls in order and retains terminal tool details across late updates. A single work row reflects live waiting, streaming, tool, approval and stopping states. Reconnection suppresses active indicators until replay catches up. The three runtime profiles, unified and reduced motion choices, optional elapsed time, and optional tool animation are covered by [the runbook](runbooks/fieldwork-windows.md#activity-motion). Live Windows browser runs completed and independently checked a fixture file for all three runtimes, including one-time approvals for Command Code and OpenCode. The motion and chronology changes passed 90 unit and integration tests, 16 Chromium tests, and the production PWA offline test. Physical Galaxy acceptance for the activity update remains open.

## Command Code Cloud candidate

The same PWA can draft, submit, check, attach to, follow up on and explicitly stop Command Code Cloud tasks for repositories approved on the host. The controller uses the official Command Code 1.94 headless CLI. Command Code 1.94.0 on Windows was verified for account sign-in, scoped read-only discovery and the model catalog. No Cloud sessions were listed during the probe. Deterministic host and browser tests exercise the write paths, recovery and scope checks. Live Cloud task qualification requires an approved repository and branch, provider entitlement and app access, and a spending budget. [Cloud setup and acceptance](runbooks/fieldwork-windows.md#command-code-cloud)

The CLI reports task acceptance, current session state and available PR links. Use the native Command Code terminal for Cloud conversation and tool history and open the reported link for GitHub review. Cloud model and effort are requested settings. Cloud execution and billing operate independently of the Windows host.

## Historical maintained-controller integration

The November 24 campaign selects a [pinned Happier composition](decisions/maintained-controller.md). The pinned source, affected-file hashes and upstream Windows archive digests were checked on Linux. The restricted build, native runtime checks, migration and Android-over-cellular qualification are pending. The milestones below describe the legacy host.

- The composition builder checks reference artifacts and stages the hash-pinned Happier patch series. Earlier Linux source-only verification passed CLI and server build checks and web export; that is not a build of this draft. Candidate packaging and all runtime profiles are disabled.
- The restricted CLI binds session reads to the receiver's registered directory, denies admission after the protected policy file changes, denies unresolved methods and launches, and requires a separate decision for each ACP permission occurrence. The standalone [Windows policy and project identity helper](../native/windows-policy/README.md) passed 54 fixture checks on a supported per-user scratch path. Project identity is a passive sample, not an admission decision. The helper is unsigned and not wired into the Windows loader, which stays closed.
- The [Codex stdio witness](../qualification/codex/README.md) started, read, and resumed an isolated thread without a model turn. The [adapter witness](../qualification/codex-adapter/README.md) covers selected Happier logic and stable interrupt and completion shapes; full runtime, live cancellation and history rollback remain unqualified. The rollback-capability patch is outside the active series.
- The unregistered [Codex approval draft](../qualification/codex-approval/README.md) passed 47 offline checks, including 33 cases in the isolated policy module. Maintained runtime wiring was inspected, not executed. Live approval, request generation, and revocation across relay awaits remain unqualified.
- The restricted relay enforces loopback binding and admits the configured private HTTPS origin on HTTP and Socket.IO. Current device grants are checked during token acceptance and socket event admission. A local SQLite fixture revoked one phone's active and idle sockets while another phone and the host remained connected. Owner enrollment, in-flight decision and upload fencing, and controlled backup restore remain open.
- The unregistered [device authority draft](../qualification/device-authority/README.md) passed 10 offline fixtures. The upstream Vitest and SQLite Prisma/auth cases were not run. The [C03 restore contract](../qualification/device-authority/C03-owner-restore-contract.md) is design only; protected owner startup and restore rotation before relay listen remain unimplemented and unqualified.
- The relay supports `--autostart on-demand` for local user installation. The Windows plan registers a manual task with no sign-in trigger. The standalone [Windows process owner](../native/windows-launch/README.md) passed eleven native fixture cases, including separate synthetic stdin/stdout/stderr, supervisor death, and survival of an unrelated peer. The synchronous pipe library is not wired to Codex. Task scheduling, packaged shutdown, and real adapter I/O remain unverified.
- GitHub did not start the Windows or Linux jobs at Codex witness commit `7164b75d` because of the Actions budget. [Composition workflow run](https://github.com/gthgomez/RemoteAgentConsole/actions/runs/45497483750). There is no hosted pass for that run.

## Original ACP prototype

The following sections describe the archived proof-of-concept status recorded in October 2026. The supported application and current qualification are described above.

### Milestone

Milestones 0 and 1 are complete. The deterministic fake ACP agent works through the host REST/SSE API and mobile PWA, including permissions, cancellation, process failure, reconnect, reload, and continued prompting. SQLite persists sessions, event replay, idempotency, and device auth state across host restarts. Device pairing and authenticated REST/SSE work in the PWA. Milestones 2 and 3 remain in progress: Command Code and OpenCode create sessions through the host, but real prompt/permission compatibility remains to be verified.

### Known-green commit at the time

`bea5845` — `docs: record SSE reliability hardening`

On 2026-10-13, `pnpm verify` and `pnpm build` passed on this integrated commit. All 48 host tests passed, including production static serving, SSE capacity/backpressure/recovery, persistence retention, and authentication. The build reported non-blocking Rollup annotation warnings from Zod.

The prior integrated-tree verification also passed `pnpm --filter @remote-agent-console/web test:e2e` (10 tests) and `pnpm --filter @remote-agent-console/web test:pwa`; those browser checks were not rerun for this repository publication review.

### Capabilities at the time

- Strict TypeScript/pnpm monorepo with workspace verification, build, and development commands.
- Stable ACP v1 stdio client and deterministic fake ACP child.
- Host REST API with an explicit project allowlist, loopback-only binding, per-session event sequencing, SSE replay, and idempotent mutations.
- SQLite-backed host state persists projects, sessions, turns, normalized events, permissions, idempotency responses, pairing codes, and device credential hashes. Persisted event sequences continue after restart; active turns become failed and idle sessions disconnected because runtime process resumption is not implemented yet.
- `SQLiteHostStore` implements the device `AuthStore` boundary with atomic one-time pairing and device creation, hash-only credential persistence, last-seen updates, revocation, and expired-code cleanup.
- Normal host startup enables paired-device auth, prints a one-time code, protects APIs, and rate-limits pairing attempts, auth failures, and mutations. The PWA keeps credentials in IndexedDB and uses authenticated REST plus fetch-based SSE with `Last-Event-ID` replay.
- SSE streams are capped at 64 globally and 4 per device by default. SQLite retains up to 10,000 events per session, protecting active turns and pending permissions; expired cursors get an HTTP 410 with a recovery sequence that the client uses to replay retained history. Idempotency keys are retained for seven days by default. Configure with `RAC_EVENT_HISTORY_LIMIT` and `RAC_IDEMPOTENCY_RETENTION_MS`.
- Slow SSE consumers are disconnected when the host write buffer applies backpressure, so the client can reconnect and replay. The client stops on permanent 4xx errors, honors bounded `Retry-After`, and applies capped exponential backoff to transient failures.
- Permission choices are the runtime's exact ACP options; duplicate permission events, stale pending permissions, and cross-session permission ID collisions are covered.
- Runtime process failure clears active turns and reports a sanitized visible failure.
- Mobile-first installable PWA with app-shell offline caching, device pairing, authenticated session creation/activity, tool cards, permission controls, cancellation, and reconnect/reload behavior.
- Playwright E2E covers pair/reload/invalid-code flows, authenticated SSE replay, session streaming, tool activity, permission response/cancel, completion, another prompt, reconnect, and runtime crash.
- Production host serves the built PWA app shell and static assets from `apps/web/dist` alongside the API, with SPA route fallback from one loopback service. API routes remain authenticated.
- Normal `pnpm dev` uses pairing and API authentication and prints a one-time pairing code. The `dev:test` entry point uses a per-run fixture access key and is reserved for Playwright E2E.
- The host runtime supervisor exposes the fake runtime plus Command Code and OpenCode. Both local binaries initialized ACP and created a session through the host without sending a model prompt. Observed results are in `docs/compatibility/`.

### Gaps at the time

- Live Command Code/OpenCode prompt streaming, permission, cancellation, and session continuation are unverified.
- No runtime session reattachment/resume after host restart; persisted sessions are visible but disconnected, and prompts are never replayed.
- Production PWA serving requires `pnpm build` first; development still uses Vite and its API proxy.
- No real Windows laptop + Android phone acceptance run.

### Prototype branch

`feat/fake-acp-vertical-slice`

### Blockers at the time

- Real Windows laptop and Android phone are unavailable in this environment. Windows-specific discovery has unit coverage, but native executable behavior and real-device networking still need verification on the target devices.

### Qualification tasks at the time

1. Verify real Command Code/OpenCode prompts, permissions, cancellation, and continuation.
2. Implement host-restart runtime reattachment where supported and test runtime upgrade/recovery behavior.
3. Run private Tailscale access on the Windows laptop and Android phone and record acceptance evidence.

### Device testing at the time

Not run. Browser E2E uses the integrated fake ACP runtime on Linux; `docs/runbooks/tailscale-serve.md` documents the private real-device check.

### Prototype runtime compatibility

- Command Code 1.75.1: live ACP initialize/session creation confirmed; live prompt/permission behavior pending.
- OpenCode 2.0.24: live ACP initialize/session creation confirmed; live prompt/permission behavior pending.

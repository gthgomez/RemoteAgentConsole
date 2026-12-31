# Run Fieldwork on Windows

Fieldwork uses the installed Codex, Command Code and OpenCode clients under your Windows login. Start from a built checkout with the repo's pinned pnpm and a supported Node version.

```powershell
pnpm install --frozen-lockfile
pnpm build
pwsh -File scripts/fieldwork.ps1 Start
pwsh -File scripts/fieldwork.ps1 Status
```

The launcher starts a user-level host in the background on `127.0.0.1:49318`. State and logs are under `%LOCALAPPDATA%\Fieldwork`. The first start creates an isolated acceptance project. The local `projects.json` is the allowlist. To default all three local agents to a workspace such as `D:\Workspace`, put its approved entry first. Choose another project in New session when needed. Add only directories you want fully available to paired devices and restart the host to apply changes. Treat each project ID as permanent. Use a new ID for a different canonical directory.

For private access, inspect `tailscale serve status`. Choose an unused HTTPS port and leave existing Serve entries in place. The example uses port 8443 and leaves the HTTPS root on port 443 available for an existing service.

```powershell
tailscale serve --bg --https=8443 http://127.0.0.1:49318
tailscale serve status
```

Open the Fieldwork HTTPS URL shown by Serve from Chrome on the phone while connected to Tailscale. In a local interactive terminal, generate a single-use pairing code:

```powershell
pwsh -File scripts/fieldwork.ps1 Pair
```

Enter the code on the pairing screen. Chrome's menu offers **Install app** or **Add to Home screen**. The installed app is **Fieldwork**. Use a fresh pairing code per browser profile.

Stop or restart the owned local host:

```powershell
pwsh -File scripts/fieldwork.ps1 Stop
pwsh -File scripts/fieldwork.ps1 Start
```

For startup failures, inspect `host.err.log` and `host.out.log` in the data directory. Check that the loopback listener is available and each runtime can report its version locally. For an authentication error, check sign-in from that CLI directly on Windows. Keep the data directory during upgrades and recovery. If an interrupted submission has an uncertain result, review its history before sending another prompt. Select a native session from the project's session list when offered.

## Adaptive Workspace

From a session, open **Browse sessions** on a phone or use the session navigation rail on desktop. Search by title, project, or harness. Open **Session details** to name, pin, or archive a session on the current browser. Archiving leaves the remote session and its history intact. Running and attention-needed sessions stay visible in recent while the host is reachable.

Open **Search conversation** in the session header to search retained messages and tool summaries. Use Previous or Next, or Enter and Shift+Enter, to move between matches. **Latest issue** jumps to the latest recorded error. The down-arrow returns you to the end after you scroll up. On desktop, press Enter to send and Shift+Enter for a new line. On a touch keyboard, use the Send button. Drafts stay in the current browser when a session or window closes. Ctrl+Enter or Command+Enter sends from a hardware keyboard. Type a slash to find supported commands and press Down Arrow to move into the suggestions.

Select **Copy response** below a completed reply to copy its retained Markdown. Interrupted and imported history have separate copy labels. The response menu offers plain text and the original prompt with its response. Individual code blocks and error or tool details have copy actions. If clipboard access fails, the copy dialog provides a selectable text field.

**AI review** prepares a report locally. Select sections, inspect the exact preview, then copy or download it. Fieldwork masks recognizable secrets and common local paths by default. Inspect the preview before sharing. Recorded tool outcomes and agent statements have separate labels. Independently verified artifacts and historical execution settings appear only when retained evidence supports them. Under **Session details**, select Markdown, plain text, or JSON to export the retained transcript.

Tool rows show their recorded status and duration when available. Open a row to see the details it retained.

## Session controls

Open the model and effort button in the composer to see the current model and its reasoning options. Tap or drag along the track, or use the arrow keys, Home and End. Release to apply the selection. Runtimes that return nonordinal choices use option rows. A model with one available effort shows the value as text.

Select the model name inside the picker to search by name or native identifier. Fieldwork recalls an explicitly selected effort for each model within the same live attachment when the runtime supports it. A new attachment discovers its own settings. Where the runtime supplies a default or inherits the effort, the picker identifies that choice. Review any configuration error before sending. Fieldwork keeps the draft and refreshes settings if another device has changed them.

New Codex chats start with workspace write and approvals on request. Codex supplies the reviewer from host configuration. Open **Permissions** in the chat to see the effective mode and switch among the modes the runtime offers while idle. **Auto** uses workspace write, approvals on request, and the user as reviewer. **Auto review** routes eligible approval requests to the native reviewer. New Antigravity sessions switch to **Auto** when the runtime advertises that mode; resumed sessions keep their existing mode.

Codex **Agent behavior** selects Default or Plan for the next prompt when advertised by the runtime. Changing behavior leaves permissions in effect. Command Code and OpenCode display their own advertised modes. **Session details** lists the current session settings. Use its **Technical details** to see the native session ID or disconnect a local idle session.

Use **Commands** or type `/` to find supported session commands. Choosing one fills the composer for review before sending. For Codex, `/compact` uses native app-server compaction. OpenCode and Command Code supply commands and settings through ACP.

## Appearance

In **Settings**, choose **Automatic**, **Light**, or **Dark** under **Color scheme**. For the default theme, Automatic uses the agent’s preferred scheme when available and otherwise follows the device. Fieldwork uses supported agent colors and falls back to its runtime palette.

### Activity motion

Use **Reduce motion** in **Settings** to turn off Fieldwork animations. Fieldwork also honors the device’s reduced motion preference. Previously saved theme, detail and timing choices still apply. **Reset appearance** restores the default theme, animation and activity display.

- Codex uses a web recreation of the native working shimmer and ring. Runtime default honors `[tui].animations = false`. [Codex 0.173.0 motion](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/tui/src/motion.rs) · [Status row](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/tui/src/status_indicator_widget.rs)
- Command Code uses a working shimmer and a Fieldwork `>_` cursor in the session palette. Runtime default honors `reducedMotion`. [Command Code settings](https://commandcode.ai/docs/settings) · [Mod UI reference](https://commandcode.ai/docs/mods#restyle-built-in-rows)
- OpenCode uses a web adaptation of the Mini block spinner. Runtime default maps supported `mini.work_spinner` names and honors `animations`. Inline CLI settings take precedence over the global values for these properties. [OpenCode CLI settings](https://opencode.ai/docs/cli/config#mini)

Fieldwork uses CSS and text for these effects. The appearance response contains validated choices and color tokens. CLI mods and terminal renderers run only in their native clients.

The work row follows the latest transcript output. Tool updates fill in the original row. Expand a tool to see reported details such as exit code, duration, or file counts. Approvals keep the runtime's decision choices. After a disconnect, Fieldwork catches up to the host before showing live activity again. If some replay events have expired, a note marks the gap and Fieldwork refreshes the current session state.

## Command Code Cloud

Command Code Cloud uses the same Fieldwork host and Command Code appearance. Cloud tasks use the official headless CLI and run on Command Code's remote machines. The Cloud controller is a separate Command Code 1.94 installation. A host with that version already installed can use it directly. For a host with an older local CLI, install the controller under the Fieldwork data directory so the local ACP executable continues to serve local sessions.

```powershell
$controller = Join-Path $env:LOCALAPPDATA 'Fieldwork/cloud-controller'
npm install --prefix $controller --no-save --ignore-scripts --no-audit --no-fund command-code@1.94.0
```

Use the existing Command Code sign-in. In the provider account, Cloud requires GitHub linkage, a plan with Cloud access and access to the Command Code GitHub App for the approved repository. Fieldwork's status check verifies CLI sign-in. The provider checks entitlement and repository permissions when you submit a task. [Command Code Cloud setup](https://commandcode.ai/docs/cloud#before-your-first-session)

In the host's `projects.json`, add `"cloudRepository": "owner/repo"` to the approved Git checkout's entry, then restart Fieldwork. The path must be the checkout root and its GitHub `origin` must match the entry. A Cloud task gets the entire repository from the chosen existing GitHub branch. The Windows allowlist can also contain general working folders for local sessions. Fieldwork shows when the checkout has local changes or differs from the selected GitHub branch. Use an explicit branch if the checkout has a detached HEAD.

In **New session**, choose **Command Code**, then **Cloud**. Open an available Cloud session to attach to its existing remote identity. To start new work, choose the base branch, open a draft, then review and submit the task. Model and effort are requests for the next task. Cloud's listed models and supported effort levels depend on the provider. Cloud execution uses its remote permission model and runs commands without local ACP approval prompts. During the documented beta, the provider charges for running infrastructure time and model usage. Read the provider's current plan and pricing before submitting. [Cloud pricing and limits](https://commandcode.ai/docs/cloud#pricing-and-limits)

Fieldwork records the prompt and shows the provider's current run status and reported PR link. Open that link for GitHub review, draft status, branch changes and checks. On Windows, use the qualified 1.94 controller to review the native conversation and tool history. Replace `SESSION_ID` with the ID in Fieldwork's Cloud session details.

```powershell
$controller = Join-Path $env:LOCALAPPDATA 'Fieldwork/cloud-controller/node_modules/command-code/dist/index.mjs'
node $controller --no-auto-update --safe-mode --no-skills --cloud=SESSION_ID
```

If your PATH version is already 1.94, use `cmdc --no-auto-update --safe-mode --no-skills --cloud=SESSION_ID`. Closing the phone view or stopping the Fieldwork host detaches the controller. Use **Stop cloud run** to explicitly request a remote stop, then check the reported status. Refresh or reopen the session after a network interruption. If task delivery is unconfirmed, check the submission receipt and review the scoped Cloud sessions and native conversation. A missing browser receipt check can be cleared after that review while retaining the draft. When Cloud accepted a follow-up but its next run status is unconfirmed, confirm your native review in Fieldwork after the provider reports a terminal session state. Fieldwork records that run's outcome as unconfirmed.

For a live acceptance test, use an approved disposable GitHub repository or branch and an approved budget. Start a small file-edit task, switch back to a local session while it runs, and return to confirm the remote status. Verify the file and tests on GitHub and check any reported draft PR. Reopen the same Cloud session and submit a follow-up. Start a task you can safely interrupt and use **Stop cloud run**. Compare the local checkout status before and after. Use the laptop for Windows integration, local-only instructions and physical-device tasks. The Cloud worker starts from committed repository files and the submitted prompt.

## Versioned installation and recovery

Use separate local paths for the source checkout, installation, and persistent data. The installation
contains the independent supervisor and versioned releases. Initialize with a fresh data directory.
Supervised upgrades then preserve its database and project configuration. The initial bootstrap
requires fresh managed state, including for the disposable legacy import below.

Stage a reviewed commit with the pinned package manager and a supported Node version. Run these
commands from the source checkout with the absolute installation and data paths chosen for this host.

```powershell
$revision = git rev-parse HEAD
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pwsh -NoProfile -File distribution/stage-fieldwork-release.ps1 -Repository $PWD.Path -Revision $revision -InstallRoot $installation
```

For a fresh installation, initialize the supervisor from a staged, known-good revision. Start it
as a separate process under the Windows account that owns this Fieldwork installation.

```powershell
node distribution/fieldwork-supervisor.mjs initialize $installation $dataDirectory 49318 49319 $revision
$supervisor = Join-Path $installation 'supervisor/fieldwork-supervisor.mjs'
node $supervisor run $installation
```

### Disposable legacy adoption

The offline import command is a separate path for an explicitly selected e96361b source. Use it
with disposable state and alternate ports while first handoff and rollback to the original
installation remain unqualified. Initialize a fresh managed data directory and leave its worker
stopped. Stop the disposable legacy host cleanly. Its ready marker and SQLite sidecars must be gone.

    node $supervisor adopt-legacy $installation $legacyDataDirectory $legacyPort e96361bc9c3ee6ec8070556c123ff21f5675a21d
    node $supervisor recover $installation

Run the first command in a local interactive owner terminal. The revision is the owner's
attestation of which legacy host was stopped. The supervisor checks the source paths, free ports,
closed SQLite files, expected schema, and copy integrity. It prepares a SQLite backup and exact
project allowlist while leaving the original files untouched. Repeat the same owner selection to
resume interrupted preparation. Recovery installs the prepared copies and keeps API traffic held
until it verifies the database, project allowlist, and release.

If held startup fails before commit, the supervisor records the blocked import and stops only the
identified managed host. A later recovery finishes pending cleanup without starting that host again.
An owner can also explicitly abandon a pre-commit import in the local terminal.

    node $supervisor abort-legacy $installation e96361bc9c3ee6ec8070556c123ff21f5675a21d
    node $supervisor recover $installation

Wait for local status to show failed validation and a completed rollback. This confirms the
managed candidate released its listener. Start the untouched disposable legacy installation from
its original checkout and data path, then verify it is serving and accepts the existing pairing.

    pwsh -NoProfile -File $legacyLauncher Start -DataDirectory $legacyDataDirectory -Port $legacyPort

Restart the original only before a managed commit. The abort command refuses after commit, and the
unchanged original lacks any work accepted by the managed host after activation. The supervisor does not change network routing or restart the original itself. Use a fresh managed
target to retry an abandoned import.

### Activate an approved release

Use the owner's approval for the exact verified release they asked to activate. When the agent is
running on the Fieldwork host under the same Windows account as the installed supervisor, run the
built-in authorization command in a local interactive terminal. The maintenance page is the owner
approval route when an interactive terminal under that account is unavailable.

Use the installed supervisor and the full staged revision. A local harness can get the installation
root from `RAC_FIELDWORK_INSTALL_ROOT` when it is set. The request receipt identifies the revision and
manifest digest. Confirm both against the staged release before authorizing it.

```powershell
node $supervisor request $installation $candidateRevision
if ($LASTEXITCODE -ne 0) { throw 'Fieldwork update request failed' }
# Compare the requested revision and manifest digest with the staged release.
node $supervisor authorize $installation $candidateRevision
if ($LASTEXITCODE -ne 0) { throw 'Fieldwork update authorization failed' }
node $supervisor status $installation
```

The worker verifies the candidate with isolated data and the alternate port, closes admission for
new work, and waits for accepted local turns to finish. It backs up SQLite before opening the
production database with the candidate. The worker verifies the identified release while the host
holds API traffic, commits the new revision, and verifies that the host accepts authenticated
traffic again. Failed activations before the commit restore the previous SQLite backup and release.
Open **Settings → Updates** to see the installed revision and the latest
candidate status. After the authorized revision is active, verify the private app URL serves its
built assets.

If the worker has exited, run the recovery command from Windows using the independent supervisor.
It reads the same journal and resumes the owned installation.

```powershell
node $supervisor recover $installation
```

### Stale readiness with a live listener

If a port is accepting connections and the readiness record names a different process or port,
the supervisor cannot establish ownership. Keep the listener running while local work is active.
Neither the launcher nor the supervisor should infer an owner from a stale record.

Perform recovery from a local owner terminal started outside Fieldwork. Schedule an idle window
and pause entry through the affected private route if other clients can start work. Verify the
current release HTML against its staged manifest, the exact loopback listener PID and Windows
account, and zero active local turns and pending approvals. Take a consistent SQLite backup
through the SQLite backup API while keeping the original data directory and project allowlist.
Record session, turn and device counts without exporting pairing material.

Once the owner has settled the identified listener and the port is free, the running supervisor
can quarantine the stale readiness record and restart the current release. If the worker has
exited, use the installed supervisor's existing `recover` command. Verify the fresh readiness
record, normal supervisor status, retained session and device records, and the same private HTTPS
route. Keep the backup through activation and confirm the existing phone pairing afterward.
Authorize the staged upgrade only after recovery.

### Development and fixture separation

A managed launch is explicit and binds its control directory and database together. An ordinary
development host rejects inherited managed settings before it opens SQLite. The launcher requires
an explicit managed data directory, and Start, Stop and Pair verify the release and port for that
installation. Existing readiness records are retained for recovery. Host subprocesses receive
platform and runtime environment settings, plus the installation root needed for the supervised
update-request command. Playwright starts an in-memory browser fixture with fake agents, separate
loopback ports and a per-run access key. Give disposable host fixtures their own data directories
and ports.

### Independent owner maintenance

The installed supervisor can expose a separate, loopback-only maintenance page. Enroll it once
from an interactive Windows owner terminal with a reviewed supervisor artifact. Supply the SHA-256
of the supervisor file from that artifact. The installer preserves the previous supervisor file
and restarts the existing scheduled task. It leaves the app listener online and checks that
the exact installed supervisor owns the new loopback listener. Add `-Preflight` to check the
artifact, paths, scheduled task and idle journal before touching the installation. Run enrollment
directly in the owner terminal to preserve its console input and output.

```powershell
$root = Join-Path $env:LOCALAPPDATA 'FieldworkManagedHost'
& .\distribution\install-maintenance-supervisor.ps1 -InstallRoot $root -Source $reviewedSupervisor -ExpectedSha256 $reviewedHash -MaintenanceOrigin 'https://YOUR-NODE.YOUR-TAILNET.ts.net:8444' -MaintenancePort 49320
```

Keep the credential shown by enrollment in the owner's password manager. It is independent of
Fieldwork pairing. Use a free loopback port and an unused private Tailscale HTTPS port. With
authorization to configure the route, map only that new HTTPS port to the enrollment's loopback
port. For the example above, use `tailscale serve --bg --https=8444 http://127.0.0.1:49320`.
Keep the existing app route on its original port. A repeated owner enrollment rotates the
maintenance credential and invalidates phone grants that the worker has yet to claim.
An activation already in its journal continues to a safe result. Restart the supervisor
after changing the listen port. Use the installer for rotation so it can stop the supervisor before
writing the new grant authority.

Save the maintenance URL on the owner device. Its request list remains available while the app
host is offline. Open a request, compare its revision and manifest digest with the prepared
release, then authorize immediately or choose an activation time. A request can be cancelled
before authorization or after a grant while the supervisor has yet to claim it. A failed attempt with a recorded rollback can be authorized again for the same sealed
artifact. The earlier outcome stays in the supervisor's maintenance history.

Authorization binds the declared release tree to the request. The worker checks the sealed
files and internal dependency links before validation, and verifies the release again at
startup. Legacy artifacts can be used to recover the installed release. New phone approvals
require a sealed manifest. The worker records validation, drain, activation, and rollback
through the existing journal. Committed recovery opens the current database and release.
If the installed release fails to start and production ownership is demonstrably idle, the
worker can validate and activate an explicitly approved replacement from the current database.
It takes a fresh backup before starting the replacement. If the replacement fails before commit,
the database is preserved and maintenance shows the failed attempt. A live listener with
unverifiable ownership still requires the stale-readiness procedure.
If files for the committed release are missing, restore that exact sealed release from a
trusted copy at its original installation path and run `recover`. Preserve the current
database. The pre-update backup predates work accepted after activation.
The maintenance credential controls this installation at the application layer. It shares
the Windows account's filesystem boundary with the installed supervisor.

The install root and authorization files belong to the local Windows owner. A harness with full
access under that account has the same filesystem rights as the owner. Keep ordinary development
in separate checkouts and give full access only to work that needs it.

## Provide files to one conversation

Use **Files → Copy file request** to identify the destination session. A trusted local
agent can run the following from the release directory with the host vault location (the vault directory beside the host database),
the Fieldwork session ID and explicit paths to finished outputs it created.

```powershell
node scripts/provide-files.mjs $vault --session $sessionId $report $screenshot
```

An agent holding the ID of an accepted input attachment can instead use
`--attachment $attachmentId` to identify its session. The attachment itself is never
copied. Open Files again or refresh to see the snapshots. Filter by part of a file name.
Preview supported images or text, or download a file by name. Open a downloaded offline
HTML report separately. Fieldwork never runs supplied HTML in its app origin.

The trusted boundary is the local OS account with write access to the private vault.
Publish only intended results, never secrets, source folders or arbitrary paths from
messages. Use portable ASCII names and regular files of at most 25 MiB each. The
publisher copies each output into agent-outputs and commits its metadata last.
Existing path-based registrations remain on disk for rollback and must be explicitly
republished to appear. The former HTTP registration operation now returns 403.

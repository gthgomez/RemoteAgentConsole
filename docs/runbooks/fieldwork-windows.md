# Run Fieldwork on Windows

Fieldwork uses the installed Codex, Command Code and OpenCode clients under your Windows login. Start from a built checkout with the repo's pinned pnpm and a supported Node version.

```powershell
pnpm install --frozen-lockfile
pnpm build
pwsh -File scripts/fieldwork.ps1 Start
pwsh -File scripts/fieldwork.ps1 Status
```

The launcher starts a user-level host in the background on `127.0.0.1:49318`. State and logs are under `%LOCALAPPDATA%\Fieldwork`. The first start creates an isolated acceptance project. The local `projects.json` is the allowlist. To default all three local agents to a workspace such as `D:\Workspace`, put its approved entry first. Choose another project in New session when needed. Add only directories you want fully available to paired devices and restart the host to apply changes. Treat each project ID as permanent. Use a new ID for a different canonical directory.

### Isolated Git worktrees

For a local Git repository, create a dedicated worktree directory on the host and add its
absolute path as `worktreeRoot` on the repository's entry in `projects.json`. Use the
physical directory path outside the allowlisted project directories. Restart
Fieldwork and choose **New session → Workspace → New Git worktree**. A generic folder such
as `D:\Workspace` can still be opened as a project checkout. To offer worktrees for one of
its repositories, add that repository's root as its own allowlisted project.

Fieldwork starts from the current committed HEAD and creates a separate `fieldwork/<id>`
branch and working directory. Source edits, untracked files, and dependency installations
stay in the source checkout. Fieldwork skips Git hooks, checkout filters, and submodule setup
during provisioning. Initialize project dependencies, submodules, or Git LFS contents
in the new worktree when the task needs them.

Use **Resume in worktree** on a disconnected session to reopen its native conversation in the
same directory. Fieldwork checks the saved identity of the checkout and Git metadata on reopen.
A moved or replaced worktree needs attention on the host. Existing CLI browsing
lists sessions for the original repository directory. Fieldwork retains the worktree and branch
after disconnects, host restarts, and failed launches. Review their contents on the host before
retiring them.

If Fieldwork loses a launch response, retry the same selection to recover its receipt,
including after closing and reopening the app. A retry only checks for a receipt.
If the receipt is missing, expired, or interrupted, review Sessions and acknowledge
the review before starting a fresh request.

Codex reopens in read-only mode with approvals off. Change the mode from the session
toolbar when the task needs broader permissions. For Command Code and OpenCode, confirm
the resumed execution mode in the toolbar. Fieldwork pauses prompts while the mode is
unavailable or has changed since confirmation.

Worktrees separate checked-out files and branches. They share the Git object store and
repository configuration, Windows account, runtime permissions and capacity, and host
CPU, memory and disk. Fieldwork provisions one worktree at a time per Git repository and
keeps the existing host-wide limit of four open local runtime sessions. Keep local Git
configuration and the approved directory locations stable during provisioning. Worktrees
use each runtime's normal sandbox and approval settings. The Windows account and its
filesystem permissions govern access outside the checkout.

### Private access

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

## Session controls

The model button above the composer opens model search and the reasoning options for the current model. Changes apply to the next prompt. Use **Commands** or type `/` to find supported session commands. Choosing one fills the composer for review before sending. For Codex, `/compact` uses native app-server compaction. OpenCode and Command Code supply commands and settings through ACP.

## Appearance

Follow CLI uses allowlisted color tokens and supplements them with contrast-checked application colors. Command Code supplies its explicit light or dark preference. Codex custom TextMate themes affect syntax colors. OpenCode uses its explicit mode, a supported custom V2 palette, or the built-in Night Owl mapping verified against OpenCode 2.4.4. System mode follows the browser's preferred appearance. An unavailable palette falls back to Fieldwork's runtime treatment. Settings also offers Runtime default and Custom.

### Activity motion

Open **Appearance → Activity motion** to choose **Runtime default**, **Fieldwork unified**, or **Reduced motion**. Show elapsed time and Animate active tool rows are optional. When tool animation is enabled, one running tool carries the animation, and the activity row shows the count. System reduced motion overrides both animated styles.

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

Authorize the staged candidate once in a local interactive owner terminal. An engineering agent
can record the request from any local harness using the installation root in its
`RAC_FIELDWORK_INSTALL_ROOT` environment. The request returns a receipt immediately so the agent can
finish its active turn.

```powershell
node $supervisor authorize $installation $candidateRevision
node $supervisor request $installation $candidateRevision
node $supervisor status $installation
```

The worker verifies the candidate with isolated data and the alternate port, closes admission for
new work, and waits for accepted local turns to finish. It backs up SQLite before opening the
production database with the candidate. The worker verifies the identified release while the host
holds API traffic, commits the new revision, and verifies that the host accepts authenticated
traffic again. Failed activations before the commit restore the previous SQLite backup and release.
The Appearance page includes **Updates and recovery** with the installed revision and the latest
candidate status.

If the worker has exited, run the recovery command from Windows using the independent supervisor.
It reads the same journal and resumes the owned installation.

```powershell
node $supervisor recover $installation
```

The install root and authorization files belong to the local Windows owner. A harness with full
access under that account has the same filesystem rights as the owner. Keep ordinary development
in separate checkouts and give full access only to work that needs it.

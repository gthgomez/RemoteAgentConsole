# Run Fieldwork on Windows

Fieldwork uses the installed Codex, Command Code and OpenCode clients under your Windows login. Start from a built checkout with the repo's pinned pnpm and a supported Node version.

```powershell
pnpm install --frozen-lockfile
pnpm build
pwsh -File scripts/fieldwork.ps1 Start
pwsh -File scripts/fieldwork.ps1 Status
```

The launcher starts a user-level host in the background on `127.0.0.1:49318`. State and logs are under `%LOCALAPPDATA%\Fieldwork`. The first start creates an isolated acceptance project. The local `projects.json` is the allowlist. The first project is selected by default for new sessions. Add only directories you want fully available to paired devices and restart the host to apply changes. Treat each project ID as permanent. Use a new ID for a different canonical directory.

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

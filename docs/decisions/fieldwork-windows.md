# Fieldwork on Windows

Fieldwork's Node host and React PWA are the supported application for the three-agent campaign. The existing host supplies paired device access, allowlisted projects, durable session history, replayable events and idempotent commands through a single loopback listener.

| Runtime | Transport | Why |
| --- | --- | --- |
| Codex | Native app-server over stdio | Native threads, turn events, approvals and interruption. |
| Command Code | ACP over stdio | The installed CLI provides session listing and loading through the same protocol as prompts, permissions and cancellation. |
| OpenCode | ACP over stdio | OpenCode 2 exposes ACP alongside its native service. ACP keeps Fieldwork's process and permission model shared with Command Code. |

The November Happier composition required a relay, daemon, web export and Windows admission and packaging work. Its pinned reference and diagnostics remain available. The unfinished Codex branch demonstrated owned stdio and supplied protocol witnesses. It had disabled production launch profiles and lacked authenticated model-turn and phone qualification. The Fieldwork path retains fewer runtime boundaries and uses the existing SQLite history and application pairing.

Native resume wraps an existing conversation in a Fieldwork session. Runtime names and native IDs are kept distinct from Fieldwork IDs. Runtime startup revalidates the configured project. Native listing and loading are scoped to that project's canonical working directory. The host marks interrupted persisted work after startup and requires an explicit resume. Prompt submission is never automatically repeated.

Runtime passwords and provider tokens remain with the CLIs. The host discovers fixed native executables or recognized npm package entry points and launches without a shell. Only the user's configured projects admit runtime sessions. Tailscale Serve terminates private HTTPS and the Fieldwork API still requires an enrolled device.

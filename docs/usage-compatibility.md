# Fieldwork usage compatibility

Fieldwork's composer and dashboard share the usage monitor. The composer button opens current session measurements. The dashboard button opens the all-harness account view. Enter one of the following commands in the composer, including while a turn is active.

| Command | View |
| --- | --- |
| /usage | Session context, token consumption and account allowance |
| /context | Context occupancy and recent compaction |
| /limits | Account allowance |
| /usage all | All-harness overview |
| /usage refresh | Usage panel with an immediate refresh request subject to host cache and backoff |
| /usage session | Session context and recorded consumption |

The composer handles the six exact commands locally. Clients that submit one to the prompt or initial-prompt endpoint receive a usage-command response before Fieldwork reserves or opens a turn. Other slash commands still follow the existing runtime path. Runtime-native usage commands remain available in their native clients.

## Installed Windows compatibility

| Harness | Session telemetry | Account and execution telemetry |
| --- | --- | --- |
| Codex 0.174.0, ChatGPT | **DOCUMENTED** and present in the generated schema. \`thread/tokenUsage/updated\` supplies thread-cumulative counters and the last model-call counters. The last call's total is an estimate for current context value. Compaction and model changes invalidate that estimate until a new observation. | **OBSERVED** \`account/rateLimits/read\` returned a weekly window with a reset, and \`account/usage/read\` returned token activity and daily buckets. The host uses rolling windows, numeric credit balance when reported and lifetime token activity on refresh. Rate-limit notifications update an already identified connection's cached windows. |
| Codex API key, Bedrock and custom providers | **DOCUMENTED** app-server thread events depend on the configured model and billing route. Installed alternative credentials **UNKNOWN**. | **DOCUMENTED** ChatGPT account token activity is unavailable with API-key-only and Bedrock auth. External ChatGPT tokens, agent identity and personal access token are documented for account token activity. Actual responses for these modes **UNKNOWN**. |
| Command Code Local 1.96.0 | **OBSERVED** ACP v1 initializes. Installed ACP reports per-turn \`usage\`, process-local cumulative \`_meta.sessionUsage\` and \`usage_update\` context with optional cumulative USD cost. Fieldwork records reported per-turn counters once. The process-local token snapshot can restart on reattachment. | **DOCUMENTED** native terminal usage, context and statusline are available in the bound terminal. **OBSERVED** the installed read-only status command offers sign-in state without quota fields. **UNKNOWN** provider-specific account measurements through supported host interfaces. |
| Command Code Cloud 1.96.0 CLI | **OBSERVED** read-only Cloud list completed without creating a task. The account returned an empty list. | **DOCUMENTED** account usage is shown in Studio and the native terminal. **OBSERVED** Cloud CLI help exposes list, status and stop. Usage and allowance through the CLI are unsupported on this installation. |
| OpenCode 2.4.6 | **OBSERVED** ACP v1 initializes. **DOCUMENTED** per-turn tokens, context when the provider reports model window size, cumulative USD cost and compaction markers. Token usage omits child sessions. Cost can include them. | **OBSERVED** \`opencode stats --days 7 --cost --models --json\` exposes local session aggregates, model/token breakdown and cost. The all-harness overview reads a cached seven-day local snapshot when explicitly opened, using the supported standalone CLI mode. Console usage export is historical workspace activity and requires an authorized Usage:Read identity. No workspace usage export was requested. Live allowance by provider or credential type remains **UNKNOWN**. |
| Google Antigravity 1.5.26 | **OBSERVED** ACP v1 initialized on 1.5.19. **DOCUMENTED** context updates since 1.5.8. Live context comparison remains **UNKNOWN**. | **OBSERVED** Windows 1.5.26 \`agy usage --json\` returned zero turns and structured model groups with weekly and five-hour quota percentages and resets. Fieldwork reads the structured buckets for the host's active Antigravity account. **DOCUMENTED** the subcommand requires 1.5.22+ and excludes Gemini API-key auth. Older versions and unavailable account data stay explicit. |

Official references are the [Codex app-server protocol](https://developers.openai.com/codex/app-server), [ACP prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn), [Command Code ACP guide](https://commandcode.ai/docs/acp), [Command Code Cloud guide](https://commandcode.ai/docs/cloud), [OpenCode ACP guide](https://opencode.ai/docs/cli/acp), [OpenCode usage export](https://opencode.ai/docs/console/api/usage-export), [Antigravity CLI changelog](https://antigravity.google/docs/changelog/?tab=cli), and [Antigravity usage command](https://antigravity.google/docs/cli/commands/usage/).

## Sanitized native observations

- Codex version command returned \`codex-cli 0.174.0\`. Native generation exposed the token update, rate-limit read and update, compaction notification and account token-activity read.
- Codex stdio sent only \`initialize\`, \`initialized\`, \`account/read\` with token refresh disabled, \`account/rateLimits/read\` and \`account/usage/read\`. The account type was \`chatgpt\`. A bucket contained numeric \`usedPercent\`, \`windowDurationMins: 10080\` and a reset timestamp. Account usage contained a summary and an array of daily buckets.
- Command Code, OpenCode and Antigravity ACP received only initialization messages. Responses reported protocol version 1. OpenCode advertised its login method and Command Code advertised CLI sign-in. The Antigravity methods in the matrix describe offered choices.
- The OpenCode stats JSON fields included \`range\`, \`sessions\`, \`subagents\`, \`prompts\`, \`steps\`, \`tokens\`, \`cost\` and \`models\`. The token breakdown included input, output, reasoning and cache.
- Command Code Cloud list returned zero session rows. Antigravity 1.5.19 usage help returned the top-level help. After update, Antigravity 1.5.26 returned \`status: SUCCESS\`, \`num_turns: 0\`, \`command.name: usage\` and \`command.data.groups[].buckets[]\` containing \`remaining_fraction\` and \`reset_time\`. Fieldwork exposes observed percentage buckets. Native count-only bucket formats remain unverified.
- **VERIFIED on Windows:** An isolated Fieldwork host matched an independent Codex rate-limit read for window size, remaining percentage and reset. It matched an independent standalone OpenCode seven-day CLI read for session count, input and output tokens, and recorded cost. Probes did not start local turns or Cloud tasks.


## Measurement and recovery

Fieldwork stores the usage snapshot in its own SQLite table in the same transaction as the replayable session event. The original session summary format remains readable by older hosts. After a deliberate downgrade using the same database, an old client resuming across a trailing usage event may need to reload its snapshot. The update supervisor’s precommit rollback restores its database backup. It keeps the last 12 reported turn or model-call observations. The reported thread counters replace prior snapshots. Fieldwork separately totals ACP turn counters from turns it has actually seen. An absent breakdown stays absent. The host reads account snapshots for its active Codex and Antigravity accounts with in-flight coalescing, a refresh floor and exponential failure backoff. Quotas are shared across sessions rather than summed. Simultaneous distinct Codex accounts on the same host are outside the shared cache scope. The indicator suppresses unavailable, stale or disconnected percentages and the panel timestamps saved observations.

The probes above do not establish live turn accuracy. Deterministic tests exercise the command guard and normalized observations. Comparing live context, compaction, resumed histories and model changes against each native display requires an existing observed run or separately authorized live turns. Physical Galaxy qualification and production activation have separate acceptance paths.

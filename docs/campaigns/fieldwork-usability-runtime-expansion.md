# Fieldwork — Unified Usability, Runtime & Mobile Attachments Campaign

**Campaign ID:** `RAC-CAMPAIGN-2026-12-08`  
**Canonical repository:** `https://github.com/gthgomez/RemoteAgentConsole`  
**Base `origin/main`:** `08b11c3` (PR #21 merged)  
**Working branch:** `codex/fieldwork-campaign-checklist`  
**Production host (ROG-14) at campaign start:** `75b6a4bec782c7d81d85a33fa3deda47eda60d18` (HTTP 200 `/api/v1/health`, 25 sessions, 23 turns, 8,575 transcript events, 2 projects, 6 device states; untouched)  
**Installed local CLIs observed:**
- `agy`: `1.5.19` (`C:\Users\icbag\AppData\Local\agy\bin\agy.exe`)
- `codex`: `codex-cli 0.174.0`
- `opencode`: `opencode v2.4.6`
- `command-code`: `1.96.0`
- `node`: `v24.22.0`, `pnpm`: `11.21.0`

## Status Legend
- `coded` -> `tested` -> `reviewed` -> `merged` -> `staged` -> `activated` -> `device-qualified`
- `blocked` (requires owner authorization / physical device / paid budget)

## Campaign Checklist

### Cloud launch and harness appearance follow-up

This follow-up builds on `11ebd00`. It integrates direct task submission, separate drafts,
verified branch selection, a Cloud administration panel, and identity treatments for all four
harnesses. Cloud grant checks remain host-authoritative. The launcher remembers successful
choices in the browser and rechecks the selected repository before a run.

Qualification distinguishes local fixtures, hosted PR checks, a sealed release, activation,
and physical-device use. The Cloud fixtures exercise dispatch and recovery without using
provider credits. A paid Cloud run, an owner grant for this revision, and physical Galaxy
Chrome and TalkBack remain separate acceptance items.

### RAC-U01 (P0) — Conversation Restoration & Incremental Sync
- [x] **A1/A2** O(N) `reduceSessionSnapshot` verified on 50,000 events (`<24ms` in `packages/contracts/test/snapshot.test.ts`)
- [x] **B1/B4** Bounded in-memory LRU (`24` sessions / `16 MiB`) + optional partitioned IndexedDB store (`apps/web/src/session-store.ts`), cleared via `clearCachedSessions()`
- [x] **B2** Consistent `GET /api/v1/sessions/:sessionId/snapshot` endpoint + `HostClient.getSessionSnapshot` + `subscribe(..., { afterSequence })` + gapless `onHistoryGap` cursor recovery
- [x] **B3** `applyEventsBatch` + `requestAnimationFrame` SSE burst batching + `React.memo` `ActivityItem` + windowed tail rendering (`120` rows with "Show earlier activity" & search expansion)
- [x] **B5** Explicit sync states (`last-known`, `synchronizing`, `live`, `offline`, `gap`, `failed`) without replaying history as live typing

### RAC-U02 (P1) — GUI-First Project Management & Command Code Cloud Onboarding
- [x] **D1/D2/D3** `ProjectRegistryService` (`apps/host/src/projects/registry.ts`) with revision-checked atomic `projects.json` writes (`.tmp` + `.bak`), Windows path/UNC/traversal/reparse containment, bounded Git repo discovery, Cloud grant/revoke, and live reload into `store`, `app`, and `RuntimeSupervisorPort.updateProjects`
- [x] **E1/E2** `Settings -> Projects` (discover Git repos, register, add local folder, rename, archive/restore, Cloud grant/revoke) and `Settings -> Agents & connections` (installed/version/auth + offline cache toggle) in `apps/web/src/workspace-settings.tsx`
- [ ] **E3** Live paid Command Code Cloud run (`blocked` on owner-approved disposable repo/branch, entitlement, and spending budget)

### RAC-U03 (P1) — Native Google Antigravity (`agy acp`) Integration
- [x] **C1** Live `agy acp --stdio` (`1.5.19`) capability probe (`loadSession: true`, `promptCapabilities: { image: true, audio: false, embeddedContext: true }`, `configOptions`: `model`, `thought_level`, `mode`)
- [x] **C2** Registered `antigravity` via shared ACP v1 adapter (`RAC_ANTIGRAVITY_EXECUTABLE`, `%LOCALAPPDATA%\agy\bin\agy.exe`, `PATH`, `shell: false`, violet accent in `appearance.tsx`)
- [x] **C3** Live `createRuntimeSupervisor` session creation, controls (`gemini-4-hydrogen`, `high`, `default`), and prompt execution (`AGY_OK`, `turn.completed`) verified on Windows

### RAC-U04 & RAC-U05 (P1) — Default Effort, Config Confirmation, Liquid Glass & Composer
- [x] **F1** Unified `Default`/`Auto` with slider surface (`data-neutral="true"`, toggle pill, no fallback to list when `levels >= 2`) in `apps/web/src/liquid-effort.tsx`
- [x] **F2/F3** Fixed `finish()` pending hold (no snap-back while in-flight), added `effort` mismatch check in `session-tools.tsx`, and fixed-height `.selector-status-slot` (zero layout shift)
- [x] **G1/G2** Liquid-glass rail/thumb polish (`24px` thumb, reserved label width, `>=44px` slider target, forced-colors & reduced-motion preserved)

### RAC-U06 & RAC-U07 (P1) — Secure Mobile Attachments, Native Delivery & Artifact Downloads
- [x] **H1/H2** `AttachmentVault` (`apps/host/src/attachments/vault.ts`) in host data dir (`vault/attachments`), OWASP magic-byte + extension validation (blocks HTML/SVG/EXE/empty), sanitized filenames, UUID `.bin` storage, `AttachmentSummary` metadata-only SSE/transcript, `PromptRequest.attachmentIds` + idempotency fingerprint binding
- [x] **I1** Native multimodal delivery: ACP `image` base64 + `resource` embedded text + staged path fallback (`packages/acp-client`), Codex `localImage` (`apps/host/src/runtime-codex.ts`, verified against `codex-cli 0.174.0` `UserInput.ts`), Cloud binary attachments rejected (`400 attachments_unsupported_cloud`)
- [x] **I2** Mobile composer `+` picker, drag/drop, attachment chips, and attachment-only prompts in `apps/web/src/session-workspace.tsx`
- [x] **J1** `registerArtifact` + `GET /api/v1/sessions/:sessionId/artifacts/:artifactId/download` with canonical project containment, immutable digest snapshot, `nosniff`, `sandbox` CSP, and `Content-Disposition: attachment`

### RAC-U08 — Integrated Qualification & Independent Review
- [x] **K1** Independent read-only code review completed; all 9 findings addressed and re-verified (`biome check`, `check:workspace`, `typecheck`, `build`, all package/host tests, Playwright PWA + E2E)
- [ ] **K2/K3** Staged release activation on ROG-14 and physical Galaxy Chrome/TalkBack acceptance (`blocked` on owner maintenance grant and physical device access)

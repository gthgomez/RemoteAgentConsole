import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import type { EventEnvelope } from "@remote-agent-console/contracts";

const firstFragment =
  "I inspected **permissions**. λ\n\n\u0060\u0060\u0060sh\nprintf 'λ  '\n\u0060\u0060\u0060";
const lastFragment = "\n\nThe command exited with code 1.\n";
const secret = "synthetic-private-credential";
const task = `Check "D:\\Owner private\\workspace" with api_key=${secret}`;
const timestamp = "2026-12-05T20:00:00.000Z";

async function openFixture(page: Page, completed = true, receipt = false) {
  const session = {
    id: "review-fixture",
    machineId: "desktop-fixture",
    runtimeId: "codex",
    projectId: "project",
    status: "idle",
    createdAt: timestamp,
    updatedAt: timestamp,
    activeTurnId: null,
  };
  const base = { sessionId: session.id, machineId: session.machineId, timestamp };
  const turnId = "review-turn";
  const frames: EventEnvelope[] = [
    {
      ...base,
      eventId: "start",
      sequence: 1,
      eventType: "turn.started",
      payload: { turnId },
    },
    {
      ...base,
      eventId: "prompt",
      sequence: 2,
      eventType: "message.user",
      payload: { turnId, text: task },
    },
    {
      ...base,
      eventId: "first",
      sequence: 3,
      eventType: "message.delta",
      payload: { turnId, messageId: "response", text: firstFragment },
    },
    {
      ...base,
      eventId: "tool",
      sequence: 4,
      eventType: "tool.updated",
      payload: {
        turnId,
        toolCallId: "fixture-test",
        title: "Run npm test",
        status: "failed",
        details: { kind: "execute", exitCode: 1, durationMs: 1250 },
      },
    },
    {
      ...base,
      eventId: "last",
      sequence: 5,
      eventType: "message.delta",
      payload: {
        turnId,
        messageId: "response",
        text: receipt ? "Success! 48 tests passed. 3 failed deployments" : lastFragment,
      },
    },
    {
      ...base,
      eventId: "complete",
      sequence: 6,
      eventType: "turn.completed",
      payload: { turnId },
    },
  ];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/projects"))
      return route.fulfill({
        json: {
          projects: [
            {
              id: "project",
              displayName: "Clipboard fixture",
              ...(receipt && { cloudRepository: "sample/example" }),
            },
          ],
        },
      });
    if (path.endsWith("/runtimes"))
      return route.fulfill({
        json: {
          runtimes: [{ id: "codex", installed: false, displayName: "Codex", capabilities: null }],
        },
      });
    if (path.endsWith("/sessions")) return route.fulfill({ json: { sessions: [session] } });
    if (receipt && path.endsWith("/artifacts"))
      return route.fulfill({
        json: {
          artifacts: [
            {
              id: "a4d9ee1f-cc9a-4ee2-af43-49f47fbc1820",
              sessionId: session.id,
              projectId: session.projectId,
              displayName: "report.txt",
              mimeType: "text/plain",
              createdAt: timestamp,
              sizeBytes: 4,
              sha256: "0".repeat(64),
            },
          ],
        },
      });
    if (receipt && path.endsWith("/download")) return route.fulfill({ status: 404 });
    if (path.endsWith("/controls")) return route.fulfill({ json: { commands: [] } });
    if (path.endsWith("/events")) {
      const last = Number(route.request().headers()["last-event-id"] ?? "0");
      const replay = completed
        ? frames
        : frames.slice(1, -1).map((event, index) => ({ ...event, sequence: index + 1 }));
      const retained = replay.filter((event) => event.sequence > last);
      return route.fulfill({
        contentType: "text/event-stream",
        headers: { "x-rac-replay-through": String(replay.length) },
        body: retained
          .map((event) => `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`)
          .join(""),
      });
    }
    return route.fulfill({ json: { session } });
  });
  await page.goto("/sessions/review-fixture");
  await expect(
    page.getByRole("button", {
      name: completed ? "Copy response" : "Copy recorded response",
      exact: true,
    }),
  ).toBeVisible({ timeout: 20_000 });
}

test("opens a shared PNG from Files and downloads the same bytes", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openFixture(page);
  const png = await readFile("public/icons/fieldwork-aurora-192.png");
  const id = "a4d9ee1f-cc9a-4ee2-af43-49f47fbc1820";
  const path = "**/api/v1/sessions/review-fixture/artifacts";
  await page.route(path, (route) =>
    route.fulfill({
      json: {
        artifacts: [
          {
            id: "a4d9ee1f-cc9a-4ee2-af43-49f47fbc1821",
            sessionId: "review-fixture",
            projectId: "project",
            displayName: "Comparison.html",
            mimeType: "application/octet-stream",
            createdAt: timestamp,
            sizeBytes: 42,
            sha256: "a".repeat(64),
          },
          {
            id,
            sessionId: "review-fixture",
            projectId: "project",
            displayName: "Preview.png",
            mimeType: "image/png",
            createdAt: timestamp,
            sizeBytes: png.length,
            sha256: createHash("sha256").update(png).digest("hex"),
          },
        ],
      },
    }),
  );
  await page.route(`${path}/${id}/download`, (route) =>
    route.fulfill({ body: png, contentType: "image/png" }),
  );
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const filter = page.getByRole("searchbox", { name: "Filter session files" });
  await filter.fill("html");
  await expect(page.getByRole("button", { name: /Download Comparison.html/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Preview file" })).toHaveCount(0);
  await filter.fill("png");
  await page.getByRole("button", { name: "Preview file" }).click();
  const image = page.getByRole("img", { name: "Preview.png" });
  await expect
    .poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
    .toBe(192);
  await image.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("shared-file.png") });
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: /Preview.png/ }).click();
  expect((await readFile(await (await download).path())).equals(png)).toBe(true);
});
test("keeps agent claims, stale check runs and missing artifacts separate", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sha = "a".repeat(40);
  let stale = false;
  let requests = 0;
  await page.route("https://api.github.com/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    requests++;
    const headers = { "access-control-allow-origin": "*" };
    if (path.endsWith("/pulls/11"))
      return route.fulfill({
        headers,
        json: {
          number: 11,
          state: "open",
          merged: false,
          head: { sha, repo: { full_name: "sample/example" } },
          base: { repo: { full_name: "sample/example" } },
        },
      });
    if (path.endsWith("/check-runs"))
      return route.fulfill({
        headers,
        json: {
          total_count: 1,
          check_runs: [
            {
              head_sha: stale ? "b".repeat(40) : sha,
              conclusion: stale ? "success" : "failure",
              status: "completed",
            },
          ],
        },
      });
    return route.fulfill({ headers, status: 404 });
  });
  await openFixture(page, true, true);
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Session files" })).toBeFocused();
  await expect(page.getByRole("button", { name: /report.txt/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Session details", exact: true }).click();
  await page.getByText("Last finished turn").click();
  await expect(page.getByText(/Test counts · Agent-reported/)).not.toContainText("3 failed");
  await expect(page.getByText(/Test counts · Agent-reported/)).toContainText("48 tests passed");
  await page.getByText("Compare with public GitHub records").click();
  await page.getByLabel("Full commit SHA").fill(sha);
  await page.getByLabel("Pull request number").fill("11");
  expect(requests).toBe(0);
  const check = page.getByRole("button", { name: "Check public revision" });
  await check.click();
  await expect(page.getByText(/1 failed or blocked/)).toBeVisible();
  stale = true;
  await check.click();
  await expect(page.getByText(/partial or stale check results/)).toBeVisible();
  await page.getByLabel("Pull request number").fill("12");
  await expect(page.getByText(/partial or stale check results/)).toHaveCount(0);
  const artifacts = page.getByRole("region", { name: "Artifacts" });
  await artifacts.getByRole("button", { name: "Refresh" }).click();
  await artifacts.getByRole("button", { name: "Preview file" }).click();
  await expect(artifacts.getByRole("alert")).toContainText("File missing");
});

test("previews a structured engineering audit without exporting prompts or local identifiers", async ({
  page,
}) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await openFixture(page);
  await page.getByRole("button", { name: "Session details", exact: true }).click();
  await page.getByText("Export conversation", { exact: true }).click();
  await page.getByRole("button", { name: "Preview engineering audit" }).click();
  const dialog = page.getByRole("dialog", { name: "Engineering audit", exact: true });
  const preview = dialog.getByRole("textbox", { name: "Audit preview" });
  const text = await preview.inputValue();
  expect(text).not.toContain("synthetic-private-credential");
  expect(text).not.toContain("review-fixture");
  const document = JSON.parse(text);
  expect(document.kind).toBe("fieldwork-engineering-audit");
  expect(document.evidence).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "recorded-runtime-event",
        status: "failed",
        details: expect.objectContaining({ exitCode: 1 }),
      }),
    ]),
  );
  await dialog.getByRole("checkbox", { name: "Include local identifiers" }).check();
  await expect(preview).toHaveValue(/review-fixture/);
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download audit", exact: true }).click();
  expect((await download).suggestedFilename()).toBe("fieldwork-engineering-audit.json");
});

test("labels imported responses without outcomes and keeps keyboard search focused", async ({
  page,
}) => {
  await openFixture(page, false);
  await expect(
    page.getByRole("button", { name: "Copy partial response", exact: true }),
  ).toHaveCount(0);
  const search = page.getByRole("searchbox", { name: "Find in conversation" });
  const searchButton = page.getByRole("button", { name: "Search conversation" });
  await expect(search).toHaveCount(0);
  await searchButton.click();
  await expect(search).toBeFocused();
  await search.fill("command");
  await search.press("Enter");
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(search).toBeFocused();
  await expect(page.getByText("1 match", { exact: true })).toBeVisible();
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(searchButton).toBeFocused();
});

test("copies original Markdown and code and previews an exact redacted review report", async ({
  context,
  page,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.addInitScript(() => {
    const writeText = navigator.clipboard.writeText.bind(navigator.clipboard);
    Object.defineProperty(navigator.clipboard, "writeText", {
      value: (text: string) => {
        Object.defineProperty(window, "fieldworkClipboardPayload", {
          configurable: true,
          value: text,
        });
        return writeText(text);
      },
    });
  });
  await page.setViewportSize({ width: 412, height: 915 });
  await openFixture(page);

  const copyResponse = page.getByRole("button", { name: "Copy response", exact: true });
  const reviewButton = page.getByRole("button", { name: "AI review", exact: true });
  const footerPosition = () =>
    reviewButton.evaluate((button) => {
      const footer = button.closest(".response-actions")?.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return { x: box.x - (footer?.x ?? 0), y: box.y - (footer?.y ?? 0), width: box.width };
    });
  const reviewPosition = await footerPosition();
  await copyResponse.click();
  await expect(copyResponse.locator("[data-copy-visible=true]")).toHaveText("Copied");
  expect(await footerPosition()).toEqual(reviewPosition);
  // Windows converts line separators when moving text through the OS clipboard.
  const clipboard = () =>
    page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"));
  const delivered = () => page.evaluate(() => Reflect.get(window, "fieldworkClipboardPayload"));
  await expect.poll(delivered).toBe(firstFragment + lastFragment);
  await expect.poll(clipboard).toBe(firstFragment + lastFragment);
  await page.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect.poll(delivered).toBe("printf 'λ  '\n");
  await expect.poll(clipboard).toBe("printf 'λ  '\n");
  const more = page.locator('summary[aria-label="More copy options"]');
  await more.click();
  await page.getByRole("button", { name: "Copy plain text", exact: true }).click();
  await expect
    .poll(clipboard)
    .toBe("I inspected permissions. λ\n\nprintf 'λ  '\n\nThe command exited with code 1.");
  await more.click();

  const review = page.getByRole("button", { name: "AI review", exact: true });
  await review.click();
  const dialog = page.getByRole("dialog", { name: "Prepare an AI review" });
  const preview = dialog.getByLabel("Report preview");
  const report = await preview.inputValue();
  expect(report).toContain("Run npm test — failed · exit 1");
  expect(report).toContain("Independent verification evidence is unavailable");
  expect(report).not.toContain(secret);
  expect(report).not.toContain("Owner private");
  expect(report).toContain("api_key=[redacted]");
  await dialog.getByRole("checkbox", { name: "Recorded tool activity", exact: true }).uncheck();
  const revised = await preview.inputValue();
  expect(revised).not.toContain("## Recorded tool activity");
  await dialog.getByRole("button", { name: "Copy review report", exact: true }).click();
  await expect.poll(delivered).toBe(revised);
  await expect.poll(clipboard).toBe(revised);
  await page.keyboard.press("Escape");
  await expect(review).toBeFocused();

  await page.getByRole("button", { name: "Session details", exact: true }).click();
  await page.getByText("Export conversation", { exact: true }).click();
  await page.getByLabel("Export format").selectOption("json");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download redacted", exact: true }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("fieldwork-conversation.json");
  const downloaded = await download.path();
  expect(downloaded).toBeTruthy();
  if (!downloaded) throw new Error("No download artifact");
  const exported = await readFile(downloaded, "utf8");
  expect(exported).not.toContain(secret);
  expect(JSON.parse(exported)).toMatchObject({
    schemaVersion: 1,
    activity: expect.arrayContaining([
      {
        id: "first",
        kind: "message",
        text: firstFragment,
        turnId: "review-turn",
        messageId: "response",
        timestamp,
      },
    ]),
  });
});

test("offers the original text for manual copying when the browser blocks the clipboard", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async () => {
          throw new Error("Clipboard fixture blocked");
        },
      },
    });
    document.execCommand = () => false;
  });
  await openFixture(page);
  await page.getByRole("button", { name: "Copy response", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Copy manually" });
  await expect(dialog.getByLabel("Text to copy")).toHaveValue(firstFragment + lastFragment);
  await dialog.getByRole("button", { name: "Select text", exact: true }).click();
  await expect(dialog.getByLabel("Text to copy")).toBeFocused();
  await expect(page.locator(".copy-label").getByText("Copied", { exact: true })).toBeHidden();
});

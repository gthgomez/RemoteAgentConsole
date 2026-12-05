import { beforeEach, expect, it, vi } from "vitest";
import { createCodexAdapter } from "../src/runtime-codex.js";

const rpc = vi.hoisted(() => ({
  initialize: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  request: vi.fn(),
  onEvent: (_frame: unknown) => {},
  onFailure: () => {},
}));

vi.mock("../src/codex-rpc.js", () => ({
  CodexRpc: class {
    initialize = rpc.initialize;
    close = rpc.close;
    request = rpc.request;
    set onEvent(handler: typeof rpc.onEvent) {
      rpc.onEvent = handler;
    }
    get onFailure() {
      return rpc.onFailure;
    }
    set onFailure(handler: typeof rpc.onFailure) {
      rpc.onFailure = handler;
    }
  },
}));

const workspace = {
  sandbox: { type: "workspaceWrite" },
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
};
const readOnly = {
  sandboxPolicy: { type: "readOnly" },
  approvalPolicy: "never",
  approvalsReviewer: "user",
};

let handleUpdate: (params: unknown) => Promise<unknown>;
beforeEach(() => {
  handleUpdate = async () => ({});
  rpc.request.mockReset().mockImplementation(async (method, params) => {
    switch (method) {
      case "thread/start":
        return { thread: { id: "thread" }, ...workspace };
      case "thread/settings/update":
        return handleUpdate(params);
      case "model/list":
      case "collaborationMode/list":
        return { data: [] };
      case "configRequirements/read":
        return { requirements: { allowedSandboxModes: ["read-only", "workspace-write"] } };
      default:
        throw new Error("Unexpected request");
    }
  });
});

async function start() {
  const adapter = createCodexAdapter(
    { command: "unused", args: [] },
    {},
    { fixture: process.cwd() },
  );
  return (await adapter.connect({ projectId: "fixture" })).createSession();
}

it("projects only native-allowed presets and confirms a change from the matching thread", async () => {
  const session = await start();
  const initial = (await session.getControls?.())?.mode;
  expect(initial?.current).toBe("workspace");
  expect(initial?.choices.map(({ value }) => value)).not.toContain("full");
  let resolveSent: (params: unknown) => void = () => {};
  const sent = new Promise<unknown>((resolve) => {
    resolveSent = resolve;
  });
  handleUpdate = async (params) => {
    resolveSent(params);
    return {};
  };

  const change = session.setControl?.({
    kind: "mode",
    value: "read-only",
    expectedRevision: initial?.revision ?? -1,
  });
  expect(await sent).toEqual({ threadId: "thread", ...readOnly });
  rpc.onEvent({
    method: "thread/settings/updated",
    params: { threadId: "another-thread", threadSettings: readOnly },
  });
  expect((await session.getControls?.())?.mode?.current).toBe("workspace");
  await expect(
    session.setControl?.({ kind: "mode", value: "workspace", expectedRevision: 0 }),
  ).rejects.toThrow("unavailable or stale");
  rpc.onEvent({
    method: "thread/settings/updated",
    params: { threadId: "thread", threadSettings: readOnly },
  });
  expect((await change)?.mode).toMatchObject({ current: "read-only", revision: 1 });
  await expect(
    session.setControl?.({ kind: "mode", value: "workspace", expectedRevision: 0 }),
  ).rejects.toThrow("unavailable or stale");
});

it("keeps the confirmed preset on native rejection and hides unavailable live controls", async () => {
  const session = await start();
  expect((await session.getControls?.())?.mode?.current).toBe("workspace");
  handleUpdate = async () => {
    throw new Error("Native rejected setting");
  };
  await expect(
    session.setControl?.({ kind: "mode", value: "read-only", expectedRevision: 0 }),
  ).rejects.toThrow("Native rejected setting");
  expect((await session.getControls?.())?.mode?.current).toBe("workspace");

  const older = await start();
  const legacy = await older.getControls?.();
  expect(legacy?.mode).toBeUndefined();
  expect(legacy?.codexExecution).toMatchObject({ sandbox: "workspace-write" });
});

it("blocks prompts when Codex acknowledges a permission change without confirming its effect", async () => {
  vi.useFakeTimers();
  try {
    const session = await start();
    expect((await session.getControls?.())?.mode?.current).toBe("workspace");
    const change = expect(
      session.setControl?.({ kind: "mode", value: "read-only", expectedRevision: 0 }),
    ).rejects.toThrow("did not confirm");
    await vi.advanceTimersByTimeAsync(4_000);
    await change;
    const unknown = await session.getControls?.();
    expect(unknown?.codexExecution).toBeUndefined();
    expect(unknown?.mode).toMatchObject({ current: "Unconfirmed", revision: 1 });
    await expect(session.prompt("Disposable request")).rejects.toThrow(
      "awaiting confirmed permissions",
    );
    rpc.onEvent({
      method: "thread/settings/updated",
      params: { threadId: "thread", threadSettings: readOnly },
    });
    expect((await session.getControls?.())?.mode).toMatchObject({
      current: "read-only",
      revision: 2,
    });
  } finally {
    vi.useRealTimers();
  }
});

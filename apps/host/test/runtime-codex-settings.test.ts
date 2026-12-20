import { dirname } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { createCodexAdapter } from "../src/runtime-codex.js";

const rpc = vi.hoisted(() => ({
  initialize: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  request: vi.fn(),
  answer: vi.fn(async () => {}),
  reject: vi.fn(async () => {}),
  onEvent: (_frame: unknown) => {},
  onFailure: () => {},
}));

vi.mock("../src/codex-rpc.js", () => ({
  CodexRpc: class {
    initialize = rpc.initialize;
    close = rpc.close;
    request = rpc.request;
    answer = rpc.answer;
    reject = rpc.reject;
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

it("follows native model pages and preserves the selected model and remembered effort through Plan", async () => {
  function nativeModel(model: string, defaultReasoningEffort = "medium") {
    return {
      model,
      displayName: model,
      defaultReasoningEffort,
      supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({
        reasoningEffort,
        description: `Native ${reasoningEffort} description`,
      })),
    };
  }
  const firstPage = [
    nativeModel("first"),
    ...Array.from({ length: 59 }, (_, index) => nativeModel(`model-${index}`)),
  ];
  const fixtures = rpc.request.getMockImplementation();
  rpc.request.mockImplementation(async (method, params) => {
    if (method === "thread/start")
      return { thread: { id: "thread" }, model: "first", reasoningEffort: "medium", ...workspace };
    if (method === "model/list")
      return params.cursor
        ? {
            data: [
              nativeModel("first"),
              nativeModel("second", "low"),
              nativeModel("no-default", "unsupported"),
            ],
            nextCursor: null,
          }
        : { data: firstPage, nextCursor: "second-page" };
    if (method === "collaborationMode/list") return { data: [{ mode: "plan", name: "Plan" }] };
    if (method === "turn/start") return { turn: { id: "live-turn", status: "inProgress" } };
    return fixtures?.(method, params);
  });

  const session = await start();
  const initial = await session.getControls?.();
  expect(initial?.modelCatalogComplete).toBe(true);
  expect(initial?.model?.choices).toHaveLength(62);
  expect(rpc.request).toHaveBeenCalledWith("model/list", {
    limit: 60,
    includeHidden: false,
    cursor: "second-page",
  });

  await session.setControl?.({ kind: "effort", value: "high" });
  expect(await session.setControl?.({ kind: "model", value: "no-default" })).toMatchObject({
    effort: { current: "Inherited" },
    effortResolution: "inherited",
  });
  expect(await session.setControl?.({ kind: "model", value: "second" })).toMatchObject({
    effort: { current: "low" },
    effortResolution: "default",
  });
  expect(await session.setControl?.({ kind: "model", value: "first" })).toMatchObject({
    effort: { current: "high" },
    effortResolution: "remembered",
    modelEffortState: "next-turn",
  });
  await session.setControl?.({ kind: "collaboration", value: "plan", expectedRevision: 0 });

  await session.prompt("Plan a harmless change");
  expect(rpc.request).toHaveBeenLastCalledWith(
    "turn/start",
    expect.objectContaining({
      model: "first",
      effort: "high",
      collaborationMode: {
        mode: "plan",
        settings: { model: "first", reasoning_effort: "high", developer_instructions: null },
      },
    }),
  );
  rpc.onEvent({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "live-turn", status: "completed" } },
  });
  expect((await session.getControls?.())?.collaboration).toMatchObject({ confirmed: "plan" });
  rpc.onEvent({
    method: "thread/settings/updated",
    params: { threadId: "another-thread", threadSettings: { model: "first", effort: "high" } },
  });
  expect((await session.getControls?.())?.modelEffortState).toBe("next-turn");
  rpc.onEvent({
    method: "thread/settings/updated",
    params: { threadId: "thread", threadSettings: { model: "first", effort: "high" } },
  });
  expect((await session.getControls?.())?.modelEffortState).toBe("runtime");
  await session.setControl?.({ kind: "model", value: "second" });
  await session.prompt("Keep planning with the other model");
  expect(rpc.request).toHaveBeenLastCalledWith(
    "turn/start",
    expect.objectContaining({
      model: "second",
      effort: "low",
      collaborationMode: {
        mode: "plan",
        settings: { model: "second", reasoning_effort: "low", developer_instructions: null },
      },
    }),
  );
});

it("coalesces Codex model refresh and expires the session catalog", async () => {
  const clock = vi.spyOn(Date, "now");
  try {
    const session = await start();
    await Promise.all([session.getControls?.(), session.getControls?.()]);
    const reads = () => rpc.request.mock.calls.filter(([method]) => method === "model/list").length;
    expect(reads()).toBe(1);
    clock.mockReturnValue(Date.now() + 300001);
    await Promise.all([session.getControls?.(), session.getControls?.()]);
    expect(reads()).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

it("reports a partial catalog when a native pagination cursor repeats", async () => {
  const fixtures = rpc.request.getMockImplementation();
  rpc.request.mockImplementation(async (method, params) =>
    method === "model/list" ? { data: [], nextCursor: "repeated" } : fixtures?.(method, params),
  );
  const session = await start();
  expect((await session.getControls?.())?.modelCatalogComplete).toBe(false);
  expect(rpc.request.mock.calls.filter(([method]) => method === "model/list")).toHaveLength(2);
});

it("uses verified command labels and safe workspace file names without retaining raw arguments", async () => {
  rpc.request.mockImplementationOnce(async () => ({
    thread: {
      id: "thread",
      cwd: process.cwd(),
      turns: [
        {
          id: "recorded",
          status: "completed",
          items: [
            {
              id: "read",
              type: "commandExecution",
              cwd: process.cwd(),
              commandActions: [{ type: "read", path: "src/fixture.ts" }],
            },
            {
              id: "outside",
              type: "commandExecution",
              cwd: dirname(process.cwd()),
              commandActions: [{ type: "read", path: "confidential.txt" }],
            },
            {
              id: "credential",
              type: "commandExecution",
              cwd: process.cwd(),
              commandActions: [{ type: "read", path: "auth.json" }],
            },
            { id: "test", type: "commandExecution", command: "npm test", exitCode: 1 },
            { id: "git", type: "commandExecution", command: "git status --short", exitCode: 0 },
            {
              id: "edit-safe",
              type: "fileChange",
              status: "completed",
              changes: [{ path: "src/example.ts" }],
            },
            {
              id: "edit-private",
              type: "fileChange",
              status: "completed",
              changes: [{ path: "private-token.txt" }],
            },
            {
              id: "raw",
              type: "commandExecution",
              command: "npm test && echo USER_PRIVATE_FIXTURE",
            },
          ],
        },
      ],
    },
    ...workspace,
  }));
  const session = await start();
  const tools = session.history?.filter((event) => event.type === "tool.updated");
  expect(tools?.map((event) => event.title)).toEqual([
    "Read fixture.ts",
    "Read file",
    "Read file",
    "Run npm test",
    "Inspect Git working tree · git status --short",
    "Edit example.ts",
    "Edit files",
    "Run command",
  ]);
  expect(tools?.find((event) => event.toolCallId === "test")?.details?.exitCode).toBe(1);
  expect(JSON.stringify(tools)).not.toContain("USER_PRIVATE_FIXTURE");
});

it("keeps Inherited effort aligned with native undefined effort and withholds undocumented file approval", async () => {
  const fixtures = rpc.request.getMockImplementation();
  rpc.request.mockImplementation(async (method, params) => {
    if (method === "thread/start") {
      return { thread: { id: "thread" }, model: "first", ...workspace };
    }
    if (method === "model/list") {
      return {
        data: [
          {
            model: "first",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
          {
            model: "second",
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
        ],
      };
    }
    if (method === "turn/start") {
      return { turn: { id: "turn-file" } };
    }
    return fixtures?.(method, params);
  });

  const session = await start();
  const initialControls = await session.getControls?.();
  expect(initialControls?.effort?.current).toBe("Inherited");
  expect(initialControls?.modelEffortState).toBe("runtime");

  // Switching to a model with no default effort while nativeEffort is undefined preserves "Inherited",
  // and switching back to native model/effort restores "runtime" instead of "next-turn".
  await session.setControl?.({ kind: "model", value: "second" });
  expect((await session.getControls?.())?.modelEffortState).toBe("next-turn");
  await session.setControl?.({ kind: "model", value: "first" });
  expect((await session.getControls?.())?.effort?.current).toBe("Inherited");
  expect((await session.getControls?.())?.modelEffortState).toBe("runtime");

  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  await session.prompt("Edit a file");
  rpc.onEvent({
    id: 501,
    method: "item/fileChange/requestApproval",
    params: { threadId: "thread", turnId: "turn-file", reason: "Update tsconfig" },
  });
  await vi.waitFor(() => {
    const req = events.find(
      (event) => (event as { type?: string }).type === "permission.requested",
    ) as { options?: Array<{ optionId: string }>; title?: string } | undefined;
    expect(req).toBeDefined();
    expect(req?.options?.map((o) => o.optionId)).toEqual(["decline", "cancel"]);
    expect(req?.title).toContain("without a displayable command");
  });
});

it("ignores a replayed start and completion while waiting for the next turn", async () => {
  const session = await start();
  const receive = vi.fn();
  session.subscribe(receive);
  const complete = (id: string) =>
    rpc.onEvent({
      method: "turn/completed",
      params: { threadId: "thread", turn: { id, status: "completed" } },
    });
  rpc.request.mockResolvedValueOnce({ turn: { id: "a" } });
  await session.prompt("one");
  complete("a");
  let confirm!: () => void;
  const pending = new Promise((resolve) => {
    confirm = () => resolve({ turn: { id: "b" } });
  });
  rpc.request.mockReturnValueOnce(pending);
  await session.prompt("two");
  rpc.onEvent({ method: "turn/started", params: { threadId: "thread", turn: { id: "a" } } });
  complete("a");
  confirm();
  await pending;
  complete("b");
  expect(receive.mock.calls.map(([event]) => event.turnId)).toEqual(["a", "b"]);
  await session.close();
});

it("retires the native ID when a start notification precedes RPC failure", async () => {
  const session = await start();
  const receive = vi.fn();
  session.subscribe(receive);
  const started = { method: "turn/started", params: { threadId: "thread", turn: { id: "a" } } };
  rpc.request.mockImplementationOnce(async () => {
    rpc.onEvent(started);
    throw new Error("lost response");
  });
  await session.prompt("one");
  expect(receive).toHaveBeenCalledWith(
    expect.objectContaining({ type: "turn.failed", turnId: "a" }),
  );
  rpc.request.mockImplementationOnce(async () => {
    rpc.onEvent(started);
    rpc.onEvent({ method: "turn/completed", params: started.params });
    return { turn: { id: "b" } };
  });
  await session.prompt("two");
  expect(receive).toHaveBeenCalledTimes(1);
  await session.close();
});

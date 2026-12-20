import type { RuntimeAdapter, RuntimeEvent } from "@remote-agent-console/runtime-core";
import { expect, it, vi } from "vitest";
import { createRuntimeSessionPort } from "../src/runtime-session-port.js";

it("does not translate a delayed terminal or approval into a new turn", async () => {
  let send: (event: RuntimeEvent) => void = () => {};
  const adapter = {
    connect: async () => ({
      createSession: async () => ({
        id: "native",
        subscribe(listener: typeof send) {
          send = listener;
          return () => {};
        },
        prompt: async () => {},
        close: async () => {},
      }),
      close: async () => {},
    }),
  } as unknown as RuntimeAdapter;
  const onEvent = vi.fn();
  const port = await createRuntimeSessionPort(adapter, {
    sessionId: "s",
    projectId: "demo",
    onEvent,
  });
  await port.prompt("one", "first");
  send({
    type: "permission.requested",
    permissionId: "p",
    turnId: "a",
    title: "Approve?",
    options: [{ name: "No", optionId: "deny" }],
  });
  send({ type: "permission.resolved", permissionId: "p", optionId: "deny" });
  send({ type: "turn.completed", turnId: "a" });
  expect(onEvent).toHaveBeenCalledTimes(3);
  onEvent.mockClear();
  await port.prompt("two", "second");
  send({ type: "turn.failed", turnId: "a", message: "late" });
  send({ type: "permission.resolved", permissionId: "p", optionId: "deny" });
  send({ type: "turn.completed", turnId: "b" });
  expect(onEvent.mock.calls).toEqual([
    [{ eventType: "turn.completed", payload: { turnId: "two" } }],
  ]);
  await port.close();
});

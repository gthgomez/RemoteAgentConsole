import { createInterface } from "node:readline";

setInterval(() => {}, 60_000);
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    respond(request.id, {
      protocolVersion: request.params.protocolVersion,
      agentCapabilities: {},
    });
  } else if (request.method === "session/new") {
    if (process.argv[2] === "session-new") {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32000,
            message: `Failed opening ${process.cwd()}/private/runtime-config`,
          },
        })}\n`,
      );
    } else {
      respond(request.id, { sessionId: "protocol-error-session" });
    }
  } else if (request.method === "session/prompt") {
    if (process.argv[2] === "raw-json-tool") {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "protocol-error-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "call_opaque_1",
              title: '{"command":"cat .env","cwd":"/tmp"}',
              kind: "execute",
              status: "in_progress",
            },
          },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: "protocol-error-session",
            toolCall: {
              toolCallId: "call_opaque_1",
              title: '{"command":"rm -rf /tmp/x"}',
              kind: "execute",
            },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          },
        })}\n`,
      );
      respond(request.id, { stopReason: "end_turn" });
      return;
    }
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32000,
          message: `Failed reading ${process.cwd()}/private/runtime-config`,
        },
      })}\n`,
    );
  }
});

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

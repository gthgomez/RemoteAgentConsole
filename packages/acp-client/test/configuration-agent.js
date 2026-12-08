import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

const legacy = process.argv.includes("--legacy");
const reportConflictingMode = process.argv.includes("--conflict");
let model = "first";
let effort = "low";
let mode = "build";
const values = (ids) => ids.map((value) => ({ value, name: value }));

function configuration() {
  return [
    {
      id: "mode",
      category: "mode",
      name: "Agent mode",
      type: "select",
      currentValue: mode,
      options: values(["build", "plan"]),
    },
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: model,
      options: values(["first", "second", "rejected", "conflict"]),
    },
    {
      id: "effort",
      category: "thought_level",
      name: "Reasoning effort",
      type: "select",
      currentValue: effort,
      options: values(model === "first" ? ["low", "high"] : ["low"]),
    },
  ];
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {} } });
  } else if (method === "session/new") {
    send({
      id,
      result: {
        sessionId: "config-session",
        ...(legacy
          ? {
              modes: {
                currentModeId: mode,
                availableModes: ["build", "plan", "review"].map((id) => ({ id, name: id })),
              },
            }
          : { configOptions: configuration() }),
      },
    });
  } else if (method === "session/set_mode" && legacy) {
    if (reportConflictingMode) {
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "current_mode_update", currentModeId: "review" },
        },
      });
    }
    mode = params.modeId;
    const releaseFile = process.argv[3];
    const timer = setInterval(() => {
      if (!releaseFile || !existsSync(releaseFile)) return;
      clearInterval(timer);
      send({ id, result: {} });
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "test-ack", description: "Legacy test response sent" }],
          },
        },
      });
    }, 25);
  } else if (method === "session/set_config_option") {
    switch (params.configId) {
      case "model":
        if (params.value === "conflict") {
          send({
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: "config_option_update", configOptions: configuration() },
            },
          });
          model = "conflict";
          effort = "low";
        } else if (params.value !== "rejected") {
          model = params.value;
          effort = "low";
        }
        break;
      case "effort":
        effort = params.value;
        break;
      case "mode":
        if (params.value === "plan") {
          send({
            method: "session/update",
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: "config_option_update", configOptions: configuration() },
            },
          });
        }
        mode = params.value;
        break;
    }
    send({ id, result: { configOptions: configuration() } });
  }
});

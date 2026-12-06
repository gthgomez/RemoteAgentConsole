import { isAbsolute } from "node:path";
import { createFakeRuntimeSupervisor } from "./fake-runtime.js";
import { createHostApp } from "./index.js";
import { canonicalizeConfiguredProjects } from "./projects/canonicalize.js";
import type { HostProject } from "./store.js";

function readTestProjects(value: string | undefined): HostProject[] {
  if (!value) return [];
  let input: unknown;
  try {
    input = JSON.parse(value);
  } catch {
    throw new Error("RAC_TEST_PROJECTS_JSON must contain a JSON array of allowlisted projects");
  }
  if (!Array.isArray(input)) throw new Error("RAC_TEST_PROJECTS_JSON must be an array");
  return input.map((entry, index) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("id" in entry) ||
      !("displayName" in entry) ||
      !("path" in entry) ||
      typeof entry.id !== "string" ||
      typeof entry.displayName !== "string" ||
      typeof entry.path !== "string" ||
      !isAbsolute(entry.path)
    ) {
      throw new Error(
        `RAC_TEST_PROJECTS_JSON entry ${index} requires id, displayName, and an absolute path`,
      );
    }
    return { id: entry.id, displayName: entry.displayName, path: entry.path };
  });
}

const portValue = Number(process.env.RAC_TEST_HOST_PORT);
if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
  throw new Error("RAC_TEST_HOST_PORT must be an integer from 1 to 65535");
}
if ([4318, 49318, Number(process.env.RAC_HOST_PORT)].includes(portValue)) {
  throw new Error("The fixture must use a port separate from the Fieldwork host");
}
const accessKey = process.env.RAC_TEST_ACCESS_KEY;
if (!accessKey || !/^[a-f0-9]{48}$/.test(accessKey)) {
  throw new Error("The fixture requires a per-run RAC_TEST_ACCESS_KEY");
}

const projects = await canonicalizeConfiguredProjects(
  readTestProjects(process.env.RAC_TEST_PROJECTS_JSON),
);
const app = createHostApp({
  machineId: "test-machine",
  projects,
  supervisor: createFakeRuntimeSupervisor({ projects }),
});

app.addHook("onRequest", async (request, reply) => {
  if (request.headers["x-fieldwork-test-key"] !== accessKey) {
    return reply.code(401).send({ error: "Fixture access denied" });
  }
});
await app.listen({ host: "127.0.0.1", port: portValue });
console.info("Fieldwork fixture listening");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}

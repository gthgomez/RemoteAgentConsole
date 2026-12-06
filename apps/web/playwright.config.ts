import { randomBytes, randomInt } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const workspaceRoot = fileURLToPath(new URL("../..", import.meta.url));
const projectAllowlist = JSON.stringify([
  { id: "e2e-project", displayName: "Local repository", path: workspaceRoot },
]);

const reservedPorts = new Set([4318, 49318, Number(process.env.RAC_HOST_PORT)]);
function fixturePort(inherited: string | undefined) {
  if (inherited !== undefined) {
    const port = Number(inherited);
    if (
      String(port) !== inherited ||
      !Number.isInteger(port) ||
      port < 20_000 ||
      port >= 49_000 ||
      reservedPorts.has(port)
    ) {
      throw new Error("Invalid inherited browser fixture port");
    }
    reservedPorts.add(port);
    return inherited;
  }
  let port: number;
  do port = randomInt(20_000, 49_000);
  while (reservedPorts.has(port));
  reservedPorts.add(port);
  return String(port);
}

// Playwright reloads this config in workers. Inherit the same endpoints and key.
const hostPort = fixturePort(process.env.RAC_TEST_PLAYWRIGHT_HOST_PORT);
const webPort = fixturePort(process.env.RAC_TEST_PLAYWRIGHT_WEB_PORT);
const key = process.env.RAC_TEST_PLAYWRIGHT_KEY ?? randomBytes(24).toString("hex");
if (!/^[a-f0-9]{48}$/.test(key)) throw new Error("Invalid inherited browser fixture access key");
process.env.RAC_TEST_PLAYWRIGHT_HOST_PORT = hostPort;
process.env.RAC_TEST_PLAYWRIGHT_WEB_PORT = webPort;
process.env.RAC_TEST_PLAYWRIGHT_KEY = key;
const fixtureEnvironment = { RAC_TEST_HOST_PORT: hostPort, RAC_TEST_ACCESS_KEY: key };

export default defineConfig({
  testDir: "./e2e",
  testIgnore: "pwa.spec.ts",
  fullyParallel: true,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://127.0.0.1:${webPort}`,
    extraHTTPHeaders: { "x-fieldwork-test-key": key },
  },
  webServer: [
    {
      command: "pnpm --filter @remote-agent-console/host dev:test",
      cwd: workspaceRoot,
      wait: { stdout: /^Fieldwork fixture listening\s*$/m },
      env: {
        ...fixtureEnvironment,
        RAC_TEST_PROJECTS_JSON: projectAllowlist,
      },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `pnpm --filter @remote-agent-console/web exec vite --host 127.0.0.1 --strictPort --port ${webPort}`,
      cwd: workspaceRoot,
      url: `http://127.0.0.1:${webPort}`,
      env: { ...fixtureEnvironment, VITE_API_BASE_URL: "" },
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});

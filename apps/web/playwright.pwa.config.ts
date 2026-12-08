import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const workspaceRoot = fileURLToPath(new URL("../..", import.meta.url));
if (Number(process.env.RAC_HOST_PORT) === 4174) {
  throw new Error("The PWA fixture must use a port separate from the Fieldwork host");
}

export default defineConfig({
  testDir: "./e2e",
  testMatch: "pwa.spec.ts",
  fullyParallel: true,
  reporter: "list",
  use: { ...devices["Desktop Chrome"], baseURL: "http://127.0.0.1:4174" },
  webServer: {
    command:
      "pnpm --filter @remote-agent-console/web build && pnpm --filter @remote-agent-console/web exec vite preview --host 127.0.0.1 --strictPort --port 4174",
    cwd: workspaceRoot,
    url: "http://127.0.0.1:4174",
    env: { VITE_API_BASE_URL: "" },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});

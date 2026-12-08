import { withoutFieldworkEnvironment } from "../src/fieldwork-environment.js";

/** Give subprocess fixtures their own Fieldwork control, data and release configuration. */
export function hostFixtureEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...withoutFieldworkEnvironment(process.env),
    ...overrides,
  };
}

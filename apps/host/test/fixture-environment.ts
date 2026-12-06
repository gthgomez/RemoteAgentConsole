/** Give subprocess fixtures their own Fieldwork control, data and release configuration. */
export function hostFixtureEnvironment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("RAC_")),
    ),
    ...overrides,
  };
}

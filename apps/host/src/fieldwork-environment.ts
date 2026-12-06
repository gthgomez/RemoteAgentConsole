/** Child runtimes and fixtures must have their own Fieldwork host configuration. */
export function withoutFieldworkEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^RAC_/i.test(key)));
}

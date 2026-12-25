/**
 * One instance per process, not per bundle.
 *
 * Next compiles the layout and each API route separately, so a module-level
 * `new Thing()` runs once per bundle that imports it. For background services
 * that means duplicate timers, scans and notifications.
 */
export function processSingleton<T>(name: string, create: () => T): T {
  const store = globalThis as unknown as Record<symbol, T | undefined>;
  const key = Symbol.for(`aiogames.${name}`);
  return (store[key] ??= create());
}

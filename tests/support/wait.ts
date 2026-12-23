/**
 * Poll until `check` returns a truthy value, and return it. Throws after
 * `timeout` milliseconds, naming `label` (a function is read at that moment).
 */
export async function until<T>(
  check: () => T | Promise<T>,
  timeout: number,
  label: string | (() => string),
  interval = 25,
): Promise<Exclude<T, false | null | undefined | 0 | "">> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined | 0 | "">;
    if (Date.now() > deadline)
      throw new Error(
        `Timed out after ${timeout}ms: ${typeof label === "string" ? label : label()}`,
      );
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

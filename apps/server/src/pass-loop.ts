const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");

/** `pass` every `ms`, never overlapping; a throw logs `error: <label> pass <name>`. Returns its stop. */
export function startPassLoop(
  pass: () => Promise<unknown>,
  ms: number,
  label: string,
  log: (line: string) => void,
): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pass();
    } catch (e) {
      log(`error: ${label} pass ${errName(e)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), ms);
  timer.unref();
  return () => clearInterval(timer);
}

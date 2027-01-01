/** Runs `run` at once, then at most once per `gap` ms and never twice at the
 *  same time. Calls that come in meanwhile share one more run at the end, so
 *  the last change is never missed. A sync announces a change per message;
 *  without this each one reloads the same list. */
export function coalesce(run: () => Promise<unknown>, gap: number): () => void {
  let busy = false;
  let again = false;
  const start = async () => {
    busy = true;
    again = false;
    const wait = new Promise((done) => setTimeout(done, gap));
    await run().catch(() => {});
    await wait;
    busy = false;
    if (again) start();
  };
  return () => {
    if (busy) again = true;
    else start();
  };
}

/** [`coalesce`] for each key on its own. */
export function coalesceByKey(run: (key: string) => Promise<unknown>, gap: number): (key: string) => void {
  const calls = new Map<string, () => void>();
  return (key) => {
    let call = calls.get(key);
    if (!call) calls.set(key, (call = coalesce(() => run(key), gap)));
    call();
  };
}

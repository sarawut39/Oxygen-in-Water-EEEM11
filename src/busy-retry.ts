// Only an explicit Apps Script BUSY response means the submission did not obtain
// the lock. Network errors are ambiguous and must be resolved by status lookup.
const submitBackoffMs = [250, 700];

export async function submitAfterBusy<T>(
  submit: () => Promise<T>, signal: AbortSignal, stillValid: () => boolean,
  onRetry: () => void,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    if (retry && !stillValid()) throw new Error("BUSY");
    try {
      return await submit();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "BUSY" || retry >= submitBackoffMs.length ||
          signal.aborted || !stillValid()) throw error;
      onRetry();
      const delay = submitBackoffMs[retry] + Math.floor(Math.random() * 150);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
}

export type HedgeAttempt = 1 | 2;

export type HedgeWinner<T> = { value: T; by: HedgeAttempt };

export type Hedge<T> = {
  first: Promise<HedgeWinner<T>>;
  requests(): HedgeAttempt;
  abort(): void;
  abortLosers(): void;
};

export function startHedge<T>(options: {
  run: (attempt: HedgeAttempt, signal: AbortSignal) => Promise<T>;
  hedgeMs: number;
  signal: AbortSignal;
  onSettled?: (attempt: HedgeAttempt, result: PromiseSettledResult<T>) => void;
}): Hedge<T> {
  const { run, hedgeMs, signal, onSettled } = options;
  const controllers = new Map<HedgeAttempt, AbortController>();
  let requests: HedgeAttempt = 1;
  let running = 0;
  let winner: HedgeAttempt | undefined;
  let decided = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abortWhere = (aborts: (attempt: HedgeAttempt) => boolean) => {
    clearTimeout(timer);
    for (const [attempt, controller] of controllers) if (aborts(attempt)) controller.abort();
  };
  const first = new Promise<HedgeWinner<T>>((resolve, reject) => {
    const stopped = () => decide(() => reject(signal.reason));
    const decide = (outcome: () => void) => {
      if (decided) return;
      decided = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stopped);
      outcome();
    };
    const ask = (attempt: HedgeAttempt) => {
      const controller = new AbortController();
      controllers.set(attempt, controller);
      running += 1;
      let started: Promise<T>;
      try {
        started = run(attempt, AbortSignal.any([signal, controller.signal]));
      } catch (error) {
        started = Promise.reject(error);
      }
      started.then(
        (value) => {
          running -= 1;
          onSettled?.(attempt, { status: "fulfilled", value });
          decide(() => {
            winner = attempt;
            resolve({ value, by: attempt });
          });
        },
        (reason: unknown) => {
          running -= 1;
          onSettled?.(attempt, { status: "rejected", reason });
          if (running === 0 && !signal.aborted) decide(() => reject(reason));
        },
      );
    };
    if (signal.aborted) return stopped();
    signal.addEventListener("abort", stopped, { once: true });
    timer = setTimeout(() => {
      requests = 2;
      ask(2);
    }, hedgeMs);
    timer.unref();
    ask(1);
  });
  return {
    first,
    requests: () => requests,
    abort: () => abortWhere(() => true),
    abortLosers: () => abortWhere((attempt) => attempt !== winner),
  };
}

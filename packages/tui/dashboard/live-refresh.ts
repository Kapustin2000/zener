export interface LiveRefreshOptions<T> {
  readonly intervalMs: number;
  readonly initial: T;
  readonly refresh: () => Promise<T>;
  readonly render: (snapshot: T) => void;
  /** Called with each keypress chunk; a returned snapshot replaces the current one and is rendered immediately. */
  readonly onKey?: (input: string) => T | undefined;
  readonly equal?: (a: T, b: T) => boolean;
}

export function runLiveRefresh<T>(options: LiveRefreshOptions<T>): Promise<void> {
  return new Promise((resolve) => {
    let snapshot = options.initial;
    let stopped = false;
    let refreshing = false;
    const equal = options.equal ?? ((a, b) => JSON.stringify(a) === JSON.stringify(b));
    const finish = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      process.off('SIGINT', onSigint);
      process.stdin.off('data', onInput);
      resolve();
    };
    const onSigint = () => finish();
    const onInput = (chunk: Buffer | string) => {
      if (String(chunk).includes('q') || String(chunk).includes('\u001b')) { finish(); return; }
      const next = options.onKey?.(String(chunk));
      if (next !== undefined && !stopped) { snapshot = next; options.render(next); }
    };
    const timer = setInterval(() => {
      if (stopped || refreshing) return;
      refreshing = true;
      void options.refresh().then((next) => {
        if (stopped || equal(snapshot, next)) return;
        snapshot = next;
        options.render(next);
      }).catch(() => { /* preserve last known snapshot; next bounded tick retries */ }).finally(() => {
        refreshing = false;
      });
    }, options.intervalMs);
    process.on('SIGINT', onSigint);
    process.stdin.on('data', onInput);
  });
}

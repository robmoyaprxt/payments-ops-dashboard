// How the page loads and keeps its data (D-03), as one piece with no browser in it, so the failure cases are tested:
//   - a full load first. Until one succeeds nothing is shown from this loader, and no poll is made: a poll holds only the last 5
//     minutes and must never be shown as the whole range;
//   - a failed full load is retried with a short backoff (1 s, 2 s, 4 s, then 8 s at most), and the error is reported with the time
//     of the next try;
//   - after the first success, a poll of the last 5 minutes every 2 s (10% jitter, a tick skipped while the previous poll runs,
//     paused while the tab is hidden), and a background reload of the whole range, the first at a random point in the first 60 s,
//     then every 60 s (10% jitter). A failed reload is retried with the same backoff while the polls go on.
// Each request takes its sequence number when it starts, and ViewState replaces a minute only with a response from a later request.
import { ViewState } from './merge.ts';
import type { Mode, PageResponse } from '../../contract/src/page.ts';

export interface LoaderOptions {
  fetchPage: (mode: Mode) => Promise<PageResponse>;
  schedule: (fn: () => void, ms: number) => () => void; // returns a function that cancels it
  random?: () => number;
  hidden?: () => boolean;
  onLoaded: (state: ViewState) => void; // the first full load succeeded: this is what the page holds from now on
  onChange: (mode: Mode) => void; // a response was merged into the state
  onError: (message: string | null, retryInMs: number | null) => void;
}

export const backoffMs = (attempt: number) => Math.min(8000, 1000 * 2 ** attempt);

export function startLoader(o: LoaderOptions): () => void {
  const random = o.random ?? Math.random;
  const state = new ViewState();
  const cancels: (() => void)[] = [];
  let alive = true,
    seq = 0,
    loaded = false,
    pollBusy = false,
    reloadBusy = false;
  const later = (fn: () => void, ms: number) => {
    if (alive) cancels.push(o.schedule(fn, ms));
  };

  // Returns the error, or null when the response was merged.
  const request = async (mode: Mode): Promise<Error | null> => {
    const n = ++seq; // taken when the request starts
    try {
      const body = await o.fetchPage(mode);
      if (!alive) return null;
      if (mode === 'poll' && !loaded) return null; // never merge a poll into a view that has no full load
      state.apply(body, n);
      if (!loaded) {
        loaded = true;
        o.onLoaded(state);
      }
      o.onChange(mode);
      return null;
    } catch (e) {
      return e as Error;
    }
  };

  // A full load, retried with backoff until it works or the loader is stopped. Resolves when it worked.
  const fullLoad = async (): Promise<boolean> => {
    for (let attempt = 0; alive; attempt++) {
      const err = await request('full');
      if (!alive) return false;
      if (!err) {
        o.onError(null, null);
        return true;
      }
      const wait = backoffMs(attempt);
      o.onError(err.message, wait);
      await new Promise<void>((resolve) => later(resolve, wait));
    }
    return false;
  };

  const poll = () => {
    later(poll, 2000 * (0.9 + random() * 0.2));
    if (o.hidden?.() || pollBusy) return;
    pollBusy = true;
    void request('poll')
      .then((err) => (err ? o.onError(err.message, null) : o.onError(null, null))) // the last result stays on the screen
      .finally(() => {
        pollBusy = false;
      });
  };
  const reload = () => {
    later(reload, 60000 * (0.9 + random() * 0.2));
    if (o.hidden?.() || reloadBusy) return;
    reloadBusy = true;
    void fullLoad().finally(() => {
      reloadBusy = false;
    });
  };

  void fullLoad().then((ok) => {
    if (!ok) return;
    poll();
    later(reload, random() * 60000);
  });
  return () => {
    alive = false;
    cancels.forEach((c) => c());
  };
}

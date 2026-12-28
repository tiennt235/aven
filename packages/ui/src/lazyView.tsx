import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { ErrorState, LoadingState } from "./primitives/States.js";

export type LazyView<P> = ComponentType<P> & {
  /** Loads the view's code ahead of its first use; rejects when it cannot be fetched (a later call tries again). */
  preload: () => Promise<void>;
};

/**
 * A view whose code is fetched when first shown, so a phone on a slow link gets the first screen without it.
 * Unlike React.lazy, a failed fetch (the link dropped) can be retried and does not take the app down, and a
 * view already loaded renders at once. `frame` places the loading and error states where the view goes.
 */
export function lazyView<P extends object>(what: string, load: () => Promise<ComponentType<P>>, frame: (props: P, state: ReactNode) => ReactNode = (_, state) => state): LazyView<P> {
  let View: ComponentType<P> | null = null;
  let loading: Promise<void> | null = null;
  const preload = () =>
    (loading ??= load().then(
      (v) => void (View = v),
      (err: unknown) => {
        loading = null;
        throw err;
      },
    ));

  function Lazy(props: P) {
    const [, setLoaded] = useState(false);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (View || failed) return;
      let live = true;
      preload().then(
        () => live && setLoaded(true),
        () => live && setFailed(true),
      );
      return () => {
        live = false;
      };
    }, [failed]);
    if (View) return <View {...props} />;
    return frame(
      props,
      failed ? (
        // After an update the daemon no longer has this page's files: only a reload helps then.
        <ErrorState className="pad" message={`Could not load the ${what}. Retry, or reload the page if Aven was just updated.`} onRetry={() => setFailed(false)} />
      ) : (
        <LoadingState className="pad" label={`Loading ${what}…`} />
      ),
    );
  }
  return Object.assign(Lazy, { preload });
}

import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Whether an element is narrower than `px`, kept current with a
 * ResizeObserver. Where there is none (tests), the element counts as wide.
 */
export function useNarrower(ref: RefObject<HTMLElement | null>, px: number): boolean {
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setNarrow(el.getBoundingClientRect().width < px);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, px]);
  return narrow;
}

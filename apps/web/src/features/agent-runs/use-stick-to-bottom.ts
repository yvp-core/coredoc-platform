import { useCallback, useLayoutEffect, useRef } from 'react';

const NEAR_BOTTOM_PX = 40;

/** Input by which the reader moves the scroll area themselves. */
const READER_INPUT = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const;

/**
 * Opens a scroll area at its end and keeps it there as content arrives, until the reader
 * scrolls up. Returns a ref for the area, or for an element inside it when `pick` finds the area.
 * With `anchorId`, it opens at the start of that element instead and keeps it there while content
 * above it loads, until the reader scrolls; only the id of the first render counts.
 */
export function useStickToBottom<T extends HTMLElement>(
  startAtEnd = true,
  pick: (node: T) => HTMLElement | null = (node) => node,
  anchorId: string | null = null,
) {
  const anchored = useRef(anchorId);
  const stuck = useRef(startAtEnd && !anchorId);
  const area = useRef<HTMLElement | null>(null);
  const detach = useRef<() => void>();
  const picker = useRef(pick);

  const settle = useCallback((el: HTMLElement) => {
    const anchor = anchored.current ? document.getElementById(anchored.current) : null;
    if (anchor) anchor.scrollIntoView?.({ block: 'start' });
    else if (stuck.current) el.scrollTop = el.scrollHeight;
  }, []);

  useLayoutEffect(() => {
    if (area.current) settle(area.current);
  });

  return useCallback(
    (node: T | null) => {
      detach.current?.();
      detach.current = undefined;
      const el = node && picker.current(node);
      area.current = el;
      if (!el) return;
      const onScroll = () => {
        // Scrolling to the anchor can reach the end; that is not the reader choosing to follow it.
        if (anchored.current) return;
        stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
      };
      const release = () => {
        anchored.current = null;
      };
      // A key pressed before anything in the area has focus goes to the body, not to the area.
      const keys = el.ownerDocument;
      el.addEventListener('scroll', onScroll, { passive: true });
      for (const type of READER_INPUT) el.addEventListener(type, release, { passive: true });
      keys.addEventListener('keydown', release, { passive: true });
      detach.current = () => {
        el.removeEventListener('scroll', onScroll);
        for (const type of READER_INPUT) el.removeEventListener(type, release);
        keys.removeEventListener('keydown', release);
      };
      settle(el);
    },
    [settle],
  );
}

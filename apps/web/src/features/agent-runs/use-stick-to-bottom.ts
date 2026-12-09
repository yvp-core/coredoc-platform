import { useCallback, useLayoutEffect, useRef } from 'react';

const NEAR_BOTTOM_PX = 40;

/**
 * Opens a scroll area at its end and keeps it there as content arrives, until the reader
 * scrolls up. Returns a ref for the area, or for an element inside it when `pick` finds the area.
 */
export function useStickToBottom<T extends HTMLElement>(
  startAtEnd = true,
  pick: (node: T) => HTMLElement | null = (node) => node,
) {
  const stuck = useRef(startAtEnd);
  const area = useRef<HTMLElement | null>(null);
  const detach = useRef<() => void>();
  const picker = useRef(pick);

  useLayoutEffect(() => {
    const el = area.current;
    if (el && stuck.current) el.scrollTop = el.scrollHeight;
  });

  return useCallback((node: T | null) => {
    detach.current?.();
    detach.current = undefined;
    const el = node && picker.current(node);
    area.current = el;
    if (!el) return;
    const onScroll = () => {
      stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    detach.current = () => el.removeEventListener('scroll', onScroll);
    if (stuck.current) el.scrollTop = el.scrollHeight;
  }, []);
}

import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useStickToBottom } from './use-stick-to-bottom';

function Area({ tick }: { tick: number }) {
  const ref = useStickToBottom<HTMLDivElement>(true, (node) => node, 'anchor');
  return (
    <div ref={ref} data-tick={tick}>
      <p id="anchor">Open question</p>
    </div>
  );
}

describe('useStickToBottom with an anchor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const scrolls = () => {
    const seen: string[] = [];
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      seen.push(this.id);
    });
    return seen;
  };

  it('keeps the anchor in place while the page renders again', () => {
    const seen = scrolls();
    const view = render(<Area tick={0} />);
    seen.length = 0;
    view.rerender(<Area tick={1} />);
    expect(seen).toEqual(['anchor']);
  });

  it('lets go once the reader presses a key, also with the focus outside the area', () => {
    const seen = scrolls();
    const view = render(<Area tick={0} />);
    fireEvent.keyDown(document.body, { key: 'PageDown' });
    seen.length = 0;
    view.rerender(<Area tick={1} />);
    expect(seen).toEqual([]);
  });

  it('stops listening for keys when the area goes', () => {
    scrolls();
    const removed = vi.spyOn(document, 'removeEventListener');
    render(<Area tick={0} />).unmount();
    expect(removed.mock.calls.some(([type]) => type === 'keydown')).toBe(true);
  });
});

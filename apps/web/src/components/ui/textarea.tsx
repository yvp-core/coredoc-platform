import * as React from 'react';

import { cn } from '@/lib/utils';

const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        'w-full min-h-16 resize-none rounded-lg bg-surface-2 border border-border-soft px-3 py-2 text-[13.5px] text-ink-1 outline-none transition-colors placeholder:text-ink-4 hover:border-border focus-visible:border-brand disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';

export { Textarea };

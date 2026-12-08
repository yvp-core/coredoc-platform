import { Link, useParams } from '@tanstack/react-router';
import { INTENT_RUN_SOURCE_KIND, type IntentItemSource } from './types.js';

/** A server-supplied url becomes a link only when it is http(s) — never `javascript:`/`file:`. */
export const httpUrl = (value: string | null | undefined): string | null => {
  if (!value) return null;
  try {
    const { protocol } = new URL(value);
    return protocol === 'https:' || protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
};

/** Only the server writes this kind, and its ref is the run's id. */
function RunSourceLabel({ source }: { source: IntentItemSource }) {
  const { slug } = useParams({ strict: false });
  const name = source.title ?? source.ref;
  return slug ? (
    <Link
      to="/w/$slug/agent-runs/$runId"
      params={{ slug, runId: source.ref }}
      className="break-words text-brand-text underline underline-offset-2"
    >
      {name}
    </Link>
  ) : (
    <span className="break-words text-ink-2">{name}</span>
  );
}

export function IntentSourceLabel({ source }: { source: IntentItemSource }) {
  if (source.kind === INTENT_RUN_SOURCE_KIND) return <RunSourceLabel source={source} />;
  const url = httpUrl(source.url);
  const name = source.title ?? source.ref;
  return (
    <span className="flex min-w-0 flex-col">
      {url ? (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="break-words text-brand-text underline underline-offset-2"
        >
          {name}
        </a>
      ) : (
        <span className="break-words text-ink-2">{name}</span>
      )}
      <span className="break-all font-mono text-[11.5px] text-ink-4">
        {source.ref}#{source.localId}
        {source.revision ? ` @ ${source.revision}` : ''}
      </span>
    </span>
  );
}

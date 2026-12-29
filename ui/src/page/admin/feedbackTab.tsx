import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from 'react-bootstrap';
import type {
  AdminFeedbackList,
  FeedbackItem,
  FeedbackStatus,
} from '../../types/feedback';
import { adminPost, timeAgo, useAdminData } from '../../util/admin';
import { Badge, Section, Status } from './adminParts';

// Feedback: what players sent through the navbar's form, newest first, one
// status at a time. The status and page live in the URL like the Users tab.

const STATUSES: { value: FeedbackStatus; label: string; action: string }[] = [
  { value: 'new', label: 'New', action: 'Move to new' },
  { value: 'done', label: 'Done', action: 'Mark done' },
  { value: 'archived', label: 'Archived', action: 'Archive' },
];

export default function FeedbackTab() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('status');
  const status = STATUSES.find((s) => s.value === requested)?.value ?? 'new';
  const page = Math.max(0, parseInt(params.get('page') ?? '0', 10) || 0);
  const { data, error, loading, reload } = useAdminData<AdminFeedbackList>(
    '/api/admin/feedback',
    { status, page }
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const show = (nextStatus: FeedbackStatus, nextPage = 0) => {
    const next: Record<string, string> = { tab: 'feedback' };
    if (nextStatus !== 'new') next.status = nextStatus;
    if (nextPage > 0) next.page = String(nextPage);
    setFailed(false);
    setParams(next);
  };

  const move = async (item: FeedbackItem, to: FeedbackStatus) => {
    setBusy(item.id);
    setFailed(false);
    try {
      await adminPost(`/api/admin/feedback/${item.id}/status`, { status: to });
      // Clearing the last item on a later page would leave an empty page.
      if (page > 0 && data?.items.length === 1) show(status, page - 1);
      else reload();
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  const total = data?.counts[status] ?? 0;
  const pages = data ? Math.max(1, Math.ceil(total / data.pageSize)) : 1;
  // The hook keeps the previous list while loading the next one; don't show
  // one status's items under another's heading.
  const items = data?.status === status ? data.items : null;

  return (
    <Section title="Player feedback">
      <div role="group" aria-label="Filter feedback" className="admin-controls">
        {STATUSES.map((s) => (
          <Button
            key={s.value}
            size="sm"
            variant={status === s.value ? 'secondary' : 'outline-secondary'}
            aria-pressed={status === s.value}
            onClick={() => show(s.value)}
          >
            {s.label}
            {data ? ` (${data.counts[s.value]})` : ''}
          </Button>
        ))}
      </div>
      <Status loading={loading} error={error} hasData={items !== null} />
      {failed && (
        <p className="text-danger" role="alert">
          Could not change the status.
        </p>
      )}
      {items?.length === 0 && <p>Nothing here.</p>}
      {items?.map((item) => (
        <article key={item.id} className="admin-feedback">
          <div className="admin-note">
            <strong>{item.kind}</strong> from{' '}
            <Link to={`/admin?tab=users&user=${item.userId}`}>
              {item.userName ?? '(no name)'}
            </Link>{' '}
            ·{' '}
            <span title={item.createdTimestamp}>
              {timeAgo(item.createdTimestamp)}
            </span>
            {item.email ? (
              <>
                {' '}
                · <a href={`mailto:${item.email}`}>{item.email}</a>
              </>
            ) : (
              <Badge>don&apos;t email</Badge>
            )}
          </div>
          <p className="admin-feedback-message">{item.message}</p>
          <div className="admin-note">
            {item.page ?? 'unknown page'} · v{item.version}
            {item.appId && (
              <>
                {' '}
                · <Link to={`/admin?tab=apps&app=${item.appId}`}>open app</Link>
              </>
            )}
            {item.userAgent && <div>{item.userAgent}</div>}
          </div>
          <div className="admin-controls" style={{ margin: '8px 0 0' }}>
            {STATUSES.filter((s) => s.value !== status).map((s) => (
              <Button
                key={s.value}
                size="sm"
                variant="outline-secondary"
                disabled={busy !== null}
                onClick={() => void move(item, s.value)}
              >
                {s.action}
              </Button>
            ))}
          </div>
        </article>
      ))}
      {pages > 1 && (
        <div className="admin-controls">
          <Button
            size="sm"
            variant="outline-secondary"
            disabled={page === 0}
            onClick={() => show(status, page - 1)}
          >
            Newer
          </Button>
          <span className="admin-note">
            Page {page + 1} of {pages}
          </span>
          <Button
            size="sm"
            variant="outline-secondary"
            disabled={page + 1 >= pages}
            onClick={() => show(status, page + 1)}
          >
            Older
          </Button>
        </div>
      )}
    </Section>
  );
}

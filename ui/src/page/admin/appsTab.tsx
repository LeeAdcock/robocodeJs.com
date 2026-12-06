import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Button, Form } from 'react-bootstrap';
import type { AdminAppSource } from '../../types/admin';
import { formatDate, timeAgo, useAdminData } from '../../util/admin';
import SampleEditor from '../sample/sampleEditor';
import {
  EDITOR_FONT_DEFAULT,
  EDITOR_FONT_MAX,
  EDITOR_FONT_MIN,
} from '../app/appEditor';
import { Badge, Section, Status } from './adminParts';

// Apps: look up one app by id and read its source, for debugging a fault seen
// in the server logs (bot.fault and ladder.match lines carry appId). The id
// lives in the URL (?tab=apps&app=…) so the Users tab can link straight here.
// Every load is logged server-side as admin.source_view.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function AppsTab() {
  const [params, setParams] = useSearchParams();
  const appId = params.get('app') ?? '';
  const [draft, setDraft] = useState(appId);
  useEffect(() => setDraft(appId), [appId]);

  const valid = UUID.test(draft.trim());
  const open = () => {
    if (!valid) return;
    const next = new URLSearchParams(params);
    next.set('app', draft.trim().toLowerCase());
    setParams(next);
  };

  return (
    <div>
      <Section
        title="App lookup"
        note="Paste an appId from the logs. Reading source is recorded in the server log (admin.source_view)."
      >
        <Form
          className="admin-controls"
          onSubmit={(e) => {
            e.preventDefault();
            open();
          }}
        >
          <Form.Control
            type="search"
            size="sm"
            placeholder="App id (uuid)"
            aria-label="App id"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            style={{ width: 340, fontFamily: 'monospace' }}
          />
          <Button size="sm" type="submit" disabled={!valid}>
            Open
          </Button>
        </Form>
      </Section>
      {UUID.test(appId) && <AppDetail appId={appId} />}
    </div>
  );
}

function AppDetail({ appId }: { appId: string }) {
  const { data, error, loading } = useAdminData<AdminAppSource>(
    `/api/admin/apps/${encodeURIComponent(appId)}`
  );
  const [, setParams] = useSearchParams();
  const [fontSize, setFontSize] = useState(EDITOR_FONT_DEFAULT);

  return (
    <>
      <Status loading={loading} error={error} hasData={data !== null} />
      {data && data.id === appId && (
        <Section title={data.name ?? '(unnamed)'}>
          <p className="admin-note">
            {data.deleted && <Badge warn>deleted</Badge>}
            {data.broken && <Badge warn>broken</Badge>}
            {data.isPublic && <Badge>public</Badge>}
            Owner{' '}
            <a
              href="#"
              onClick={(e) => {
                e.preventDefault();
                setParams({ tab: 'users', user: data.userId });
              }}
            >
              {data.ownerName ?? '(no name)'}
            </a>
            {data.ownerEmail && ` (${data.ownerEmail})`} · created{' '}
            {formatDate(data.createdTimestamp)} · last edited{' '}
            <span title={data.updatedTimestamp ?? ''}>
              {timeAgo(data.updatedTimestamp)}
            </span>{' '}
            ·{' '}
            {data.ratingGames > 0
              ? `rating ${data.rating}, ${data.ratingWins}/${data.ratingGames} wins`
              : 'unrated'}
          </p>
          <p className="admin-note">
            <code>{data.id}</code>
          </p>
          {data.source === '' ? (
            <p>This app has no source.</p>
          ) : (
            <div
              style={{
                height: 'calc(70vh + 51px)',
                border: '1px solid var(--bs-border-color, #ddd)',
              }}
            >
              <SampleEditor
                code={data.source}
                fontSize={fontSize}
                doZoomIn={() =>
                  setFontSize((f) => Math.min(EDITOR_FONT_MAX, f + 1))
                }
                doZoomOut={() =>
                  setFontSize((f) => Math.max(EDITOR_FONT_MIN, f - 1))
                }
                doZoomReset={() => setFontSize(EDITOR_FONT_DEFAULT)}
              />
            </div>
          )}
        </Section>
      )}
    </>
  );
}

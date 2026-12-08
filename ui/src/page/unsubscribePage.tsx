import React, { useState } from 'react';
import axios from 'axios';
import { Button } from 'react-bootstrap';
import { Link, useSearchParams } from 'react-router-dom';
import { brandTitle, useDocumentTitle } from '../util/useDocumentTitle';

// Where the "Unsubscribe" link in a weekly digest email lands. It confirms with
// a button instead of acting on load, because mail filters open every link in
// an email and would otherwise unsubscribe people who never clicked. Works
// signed out: the signed `u` + `t` in the link authorize it
// (server: api/email.ts).
type State =
  'idle' | 'working' | 'unsubscribed' | 'resubscribed' | 'invalid' | 'error';

export default function UnsubscribePage() {
  useDocumentTitle(brandTitle('Unsubscribe'));
  const [params] = useSearchParams();
  const u = params.get('u');
  const t = params.get('t');
  const [state, setState] = useState<State>(u && t ? 'idle' : 'invalid');

  const post = async (action: 'unsubscribe' | 'resubscribe') => {
    setState('working');
    try {
      await axios.post(`/api/email/${action}`, null, { params: { u, t } });
      setState(action === 'unsubscribe' ? 'unsubscribed' : 'resubscribed');
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response
        ?.status;
      setState(status === 404 ? 'invalid' : 'error');
    }
  };

  return (
    <div className="markdown">
      <h1>Weekly email</h1>
      {(state === 'idle' || state === 'working') && (
        <>
          <p>
            Stop the weekly RobocodeJs email about your badges and rankings?
          </p>
          <Button
            disabled={state === 'working'}
            onClick={() => void post('unsubscribe')}
          >
            Unsubscribe
          </Button>
        </>
      )}
      {state === 'unsubscribed' && (
        <>
          <p>You are unsubscribed. We won’t send you the weekly email again.</p>
          <p>
            Changed your mind?{' '}
            <Button
              variant="link"
              className="p-0 align-baseline"
              onClick={() => void post('resubscribe')}
            >
              Turn it back on
            </Button>
            .
          </p>
        </>
      )}
      {state === 'resubscribed' && (
        <p>
          The weekly email is back on. You can change this any time on your{' '}
          <Link to="/profile">badges page</Link>.
        </p>
      )}
      {state === 'invalid' && (
        <p>
          This unsubscribe link isn’t valid. If you’re signed in, you can turn
          the weekly email off on your <Link to="/profile">badges page</Link>.
        </p>
      )}
      {state === 'error' && (
        <p style={{ color: '#c0392b' }}>
          Something went wrong. Please try again.{' '}
          <Button
            variant="link"
            className="p-0 align-baseline"
            onClick={() => setState('idle')}
          >
            Back
          </Button>
        </p>
      )}
    </div>
  );
}

import { useState } from 'react';
import Modal from 'react-bootstrap/Modal';
import Button from 'react-bootstrap/Button';
import Form from 'react-bootstrap/Form';
import axios from 'axios';
import { useLocation } from 'react-router-dom';
import type { FeedbackKind } from '../types/feedback';

// The navbar's feedback form. It must list everything it attaches: the page
// path, the open app's id, the site version (added by the server) and the
// browser (the User-Agent header). The privacy policy repeats that list, so
// change both together. Never attach bot source.
//
// A draft survives closing the form, so checking something mid-thought doesn't
// lose it; only a successful send clears it.

// Mirrors MAX_FEEDBACK_LENGTH in server/src/util/limits.ts.
const MAX_LENGTH = 4000;
const CONTACT_EMAIL = 'Lee@RobocodeJs.com';

const KINDS: { value: FeedbackKind; label: string }[] = [
  { value: 'bug', label: 'Bug' },
  { value: 'idea', label: 'Idea' },
  { value: 'confusing', label: 'Confusing' },
  { value: 'other', label: 'Other' },
];

// The app a page is about: the editor (/user/:userId/app/:appId) or the public
// source view (/app/:appId).
export const appIdFromPath = (path: string): string | null =>
  path.match(/^(?:\/user\/[^/]+)?\/app\/([0-9a-f-]{36})(?:\/|$)/i)?.[1] ?? null;

interface FeedbackModalProps {
  show: boolean;
  onHide: () => void;
  signedIn: boolean;
}

const errorMessage = (err: unknown): string => {
  const status = (err as { response?: { status?: number } })?.response?.status;
  if (status === 401)
    return 'Your sign-in has expired. Sign in again, then send; your message is still here.';
  if (status === 429)
    return 'You have sent a lot of feedback recently. Please try again later.';
  return 'Could not send your feedback. Please try again.';
};

export default function FeedbackModal(props: FeedbackModalProps) {
  const page = useLocation().pathname;
  const appId = appIdFromPath(page);
  const [kind, setKind] = useState<FeedbackKind>('bug');
  const [message, setMessage] = useState('');
  const [contactOk, setContactOk] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async () => {
    if (sending || !message.trim()) return;
    setSending(true);
    setError(null);
    try {
      await axios.post('/api/feedback', {
        kind,
        message,
        contactOk,
        page,
        appId,
      });
      setSent(true);
      setKind('bug');
      setMessage('');
      setContactOk(false);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  };

  const mailto = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;

  return (
    <Modal
      show={props.show}
      onHide={props.onHide}
      onExited={() => {
        setSent(false);
        setError(null);
      }}
      centered
      aria-labelledby="feedback-title"
    >
      <Modal.Header closeButton>
        <Modal.Title id="feedback-title">Send feedback</Modal.Title>
      </Modal.Header>
      {sent ? (
        <>
          <Modal.Body role="status">
            Thanks! Your feedback has been sent.
          </Modal.Body>
          <Modal.Footer>
            <Button variant="secondary" size="sm" onClick={props.onHide}>
              Close
            </Button>
          </Modal.Footer>
        </>
      ) : !props.signedIn ? (
        <Modal.Body>
          Sign in to send feedback from here, or email {mailto}.
        </Modal.Body>
      ) : (
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <Modal.Body>
            <fieldset style={{ marginBottom: '12px' }}>
              <legend style={{ fontSize: '1em' }}>What kind?</legend>
              {KINDS.map((k) => (
                <Form.Check
                  key={k.value}
                  inline
                  type="radio"
                  name="feedback-kind"
                  id={`feedback-kind-${k.value}`}
                  label={k.label}
                  checked={kind === k.value}
                  onChange={() => setKind(k.value)}
                />
              ))}
            </fieldset>
            <Form.Group
              controlId="feedback-message"
              style={{ marginBottom: '12px' }}
            >
              <Form.Label>Your feedback</Form.Label>
              <Form.Control
                as="textarea"
                rows={5}
                autoFocus
                maxLength={MAX_LENGTH}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
              />
            </Form.Group>
            <Form.Check
              type="checkbox"
              id="feedback-contact"
              label="It's OK to follow up with me directly with questions about this feedback"
              checked={contactOk}
              onChange={(e) => setContactOk(e.target.checked)}
            />
            <div className="feedback-context">
              Sent with your message:
              <ul>
                <li>Your account</li>
                <li>Page: {page}</li>
                {appId && <li>App ID: {appId} (not its code)</li>}
                <li>Site version</li>
                <li>Browser: {navigator.userAgent}</li>
              </ul>
            </div>
            {error && (
              <div className="text-danger" role="alert">
                {error}
              </div>
            )}
          </Modal.Body>
          <Modal.Footer>
            <Button variant="secondary" size="sm" onClick={props.onHide}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={sending || !message.trim()}
            >
              {sending ? 'Sending…' : 'Send'}
            </Button>
          </Modal.Footer>
        </Form>
      )}
    </Modal>
  );
}

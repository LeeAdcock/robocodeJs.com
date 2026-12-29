import Editor, {
  EDITOR_FONT_MIN,
  EDITOR_FONT_MAX,
  EDITOR_FONT_DEFAULT,
} from './appEditor';
import axios from 'axios';
import { useParams } from 'react-router-dom';
import { useState, useEffect, useRef } from 'react';
import Toolbar from './appEditorToolbar';
import SaveIndicator, { SaveState } from './appSaveIndicator';
import AppLogsDock from './appLogsDock';
import * as prettier from 'prettier/standalone';
import babel from 'prettier/plugins/babel';
import estree from 'prettier/plugins/estree';
import Container from 'react-bootstrap/Container';
import Row from 'react-bootstrap/Row';
import Col from 'react-bootstrap/Col';
import Alert from 'react-bootstrap/Alert';
import { colors } from '../../util/colors';
import { useNavigate } from 'react-router-dom';
import { titleCase } from '../../util/titleCase';
import Arena from '../../types/arena';
import App from '../../types/app';
import { Emitter } from '../../util/emitter';
import HintText from '../../components/hintText';

interface AppPageProps {
  arena: Arena;
  doDelete: () => void;
  emitter: Emitter;
}

export const EMPTY_SAVE_PROMPT =
  "The editor is empty. Saving will erase this app's code, and it cannot be recovered. Save anyway?";

// One editor instance per app. Keying by appId remounts on an app switch, so
// a buffer (and its pending auto-save) can never outlive the app it was loaded
// from: without it, the previous app's code sat in state until the next app's
// source arrived, and a save in that window wrote it into the wrong app.
export default function AppPage(props: AppPageProps) {
  const { appId } = useParams();
  return <AppEditorPage key={appId} {...props} />;
}

function AppEditorPage(props: AppPageProps) {
  const [error, setError] = useState('');
  // Advice for one particular error, shown under it only while that error is
  // the one in the banner — so replacing or clearing `error` retires it too.
  const [hint, setHint] = useState<{ error: string; text?: string }>();
  const [notice, setNotice] = useState('');
  const [code, setCode] = useState('');
  const [app, setApp] = useState<App | null>(null);
  // A server-reported fault location to mark in the editor gutter (jump-to-line).
  const [faultAnnotation, setFaultAnnotation] = useState<{
    line: number;
    message: string;
  } | null>(null);
  // Bumped to tell the editor to clear all gutter markers (e.g. after a clean
  // recompile), regardless of whether a fault annotation was set.
  const [clearMarkers, setClearMarkers] = useState(0);
  const { userId, appId } = useParams();
  // The last source we know is persisted on the server (from the initial load
  // or an explicit/auto save). Used to skip redundant no-op saves — most
  // importantly the just-loaded source, which the debounced effect would
  // otherwise PUT straight back unchanged on every editor open. It's state
  // rather than a ref because the toolbar's saved/unsaved indicator is derived
  // from it, so a save has to re-render.
  const [savedCode, setSavedCode] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  // What the arena is running versus what's in the buffer. Undefined savedCode
  // means the initial load hasn't landed yet, so there is nothing to compare
  // and nothing worth telling the user.
  const saveState: SaveState = saving
    ? 'saving'
    : savedCode === undefined
      ? 'loading'
      : code === savedCode
        ? 'saved'
        : 'unsaved';

  // Editor font size, persisted so the preference survives reloads.
  const [fontSize, setFontSize] = useState(() => {
    const saved = Number(localStorage.getItem('editorFontSize'));
    return saved >= EDITOR_FONT_MIN && saved <= EDITOR_FONT_MAX
      ? saved
      : EDITOR_FONT_DEFAULT;
  });
  useEffect(() => {
    localStorage.setItem('editorFontSize', String(fontSize));
  }, [fontSize]);
  const zoomIn = () =>
    setFontSize((size) => Math.min(EDITOR_FONT_MAX, size + 1));
  const zoomOut = () =>
    setFontSize((size) => Math.max(EDITOR_FONT_MIN, size - 1));
  const zoomReset = () => setFontSize(EDITOR_FONT_DEFAULT);

  const navigate = useNavigate();

  const appRenamedListener = (event: unknown) => {
    const e = event as { appId: string; name: string };
    setApp((app) => {
      if (e.appId === appId && app) {
        app.name = e.name;
        return { ...app, name: e.name };
      }
      return app;
    });
  };

  // A crash in this bot (any fatal fault: load/handler/timer/init/…) arrives as a
  // structured `botFault`. Surface the code + message prominently, and — when the
  // sandbox reported a line — mark that line in the editor gutter.
  const botFaultListener = (event: unknown) => {
    const e = event as {
      appId: string;
      code: string;
      message: string;
      hint?: string;
      line?: number;
    };
    if (e.appId !== appId) return;
    setError(`${e.code}: ${e.message}`);
    setHint({ error: `${e.code}: ${e.message}`, text: e.hint });
    setTimeout(() => setError(() => ''), 15000);
    if (typeof e.line === 'number')
      setFaultAnnotation({ line: e.line, message: `${e.code}: ${e.message}` });
  };

  useEffect(() => {
    props.emitter.addListener('appRenamed', appRenamedListener);
    props.emitter.addListener('botFault', botFaultListener);
    return () => {
      props.emitter.removeListener('appRenamed', appRenamedListener);
      props.emitter.removeListener('botFault', botFaultListener);
    };
  });

  useEffect(() => {
    axios.get(`/api/user/${userId}/app/${appId}/source`).then((res) => {
      // The freshly loaded source is already what's on the server.
      setSavedCode(res.data);
      setCode(res.data);
    });
    axios
      .get(`/api/user/${userId}/app/${appId}`)
      .then((res) => setApp(res.data));
  }, [userId, appId]);

  // True when `source` would erase code that is currently saved.
  const isWipe = (source: string) =>
    source.trim() === '' && !!savedCode && savedCode.trim() !== '';

  // The one path that persists source. `savedCode` only advances once the PUT
  // resolves, so a failed save leaves the indicator reading "Unsaved changes"
  // — the point of the indicator is that it never claims the arena has code it
  // doesn't have.
  const saveSource = (source: string) => {
    // Until this app's source has loaded the buffer isn't its code (it's the
    // initial ''), so there is nothing safe to write.
    if (savedCode === undefined) {
      return Promise.reject(new Error('source not loaded'));
    }
    // Never silently replace saved code with an empty buffer: the server keeps
    // no history, so that write is unrecoverable. (A stale-closure Ctrl-S once
    // did exactly this.) An explicit save asks first; a decline rejects like a
    // failed save so the follow-up compile/reboot doesn't run.
    if (isWipe(source) && !window.confirm(EMPTY_SAVE_PROMPT)) {
      return Promise.reject(new Error('empty save declined'));
    }
    setSaving(true);
    return axios
      .put(`/api/user/${userId}/app/${appId}/source`, source, {
        headers: { 'content-type': 'application/octet-stream' },
      })
      .then(() => {
        setSavedCode(source);
      })
      .catch(() => {
        setNotice('');
        setError('Could not save your changes. Check your connection.');
        setTimeout(() => setError(''), 15000);
        throw new Error('save failed');
      })
      .finally(() => setSaving(false));
  };

  // Debounced auto-save of the current code (30s after the last edit).
  useEffect(() => {
    // Nothing changed since the last save/load, or the load hasn't landed yet
    // — skip the pointless PUT.
    if (savedCode === undefined || code === savedCode) return;
    // Clearing the editor (e.g. select-all before a paste) must not autosave
    // over the stored code; only an explicit, confirmed save can do that.
    if (isWipe(code)) return;
    const timer = setTimeout(() => {
      saveSource(code)
        .then(() => {
          setNotice('Saved automatically.');
          setTimeout(() => setNotice(''), 4000);
        })
        // saveSource already surfaced the failure in the error banner.
        .catch(() => undefined);
    }, 30000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, savedCode, userId, appId]);

  // Leaving the editor (another app, another page) must not drop edits the
  // debounce hasn't saved yet: flush them on unmount. The ref carries the
  // latest buffer into the cleanup; a deleted app is skipped.
  const pendingSave = useRef({ code, savedCode, deleted: false });
  pendingSave.current = { ...pendingSave.current, code, savedCode };
  useEffect(
    () => () => {
      const { code, savedCode, deleted } = pendingSave.current;
      if (deleted || savedCode === undefined || code === savedCode) return;
      if (code.trim() === '' && savedCode.trim() !== '') return;
      axios
        .put(`/api/user/${userId}/app/${appId}/source`, code, {
          headers: { 'content-type': 'application/octet-stream' },
        })
        .catch(() => undefined);
    },
    // userId/appId are fixed for this instance (it is keyed by appId).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  // Closing or reloading the tab can't be flushed reliably, so warn instead.
  const unsaved = saveState === 'unsaved';
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  const doExecute = () => {
    saveSource(code)
      .then(() => axios.post(`/api/user/${userId}/app/${appId}/compile`))
      .then(() => {
        setNotice('Saved. The arena is running your latest code.');
        setTimeout(() => setNotice(''), 4000);
      })
      .catch(() => undefined);
  };

  // Reboot: save the current code, then re-run the bot's START handler. Plain
  // saving updates the logic without re-initializing, so this is the explicit
  // way to re-run startup setup.
  const doReboot = () => {
    saveSource(code)
      .then(() => axios.post(`/api/user/${userId}/app/${appId}/reboot`))
      .then(() => {
        setNotice('Saved. Your bots restarted with your latest code.');
        setTimeout(() => setNotice(''), 4000);
      })
      .catch(() => undefined);
  };

  const doDelete = () => {
    pendingSave.current.deleted = true;
    axios
      .delete(`/api/user/${userId}/app/${appId}`)
      .then(props.doDelete)
      // The just-deleted app's editor route no longer points at anything, so
      // return to the homepage (the arena stays in the right pane; the navbar's
      // app list is refreshed by props.doDelete).
      .then(() => navigate(`/`))
      // Still here with the app intact: edits must flush on leave again.
      .catch(() => {
        pendingSave.current.deleted = false;
      });
  };

  // Flip the app's source between public and private (GitHub #117). The server
  // is the source of truth; the local app record is updated once the PUT lands
  // so the switch never shows a state the server didn't accept.
  const doToggleVisibility = () => {
    if (!app) return;
    const next = !app.public;
    axios
      .put(`/api/user/${userId}/app/${appId}/visibility`, { public: next })
      .then(() => {
        setApp((current) => (current ? { ...current, public: next } : current));
        setError('');
        setNotice(
          next
            ? 'This app is now public. Anyone can read its source from the rankings or from an arena it was added to.'
            : 'This app is now private. Only you can read its source.'
        );
        setTimeout(() => setNotice(''), 6000);
      })
      .catch(() => {
        setNotice('');
        setError('Could not change the app’s visibility. Please try again.');
        setTimeout(() => setError(''), 15000);
      });
  };

  // Copy a share link for this app to the clipboard. The link points at the
  // /add-app/:appId landing page, which lets whoever follows it add this app to
  // their own arena by reference (its source stays owner-private unless the
  // app is public — see doToggleVisibility). Uses the
  // async Clipboard API where available (needs a secure context), with a
  // legacy execCommand fallback for plain-http / older browsers.
  const doShare = () => {
    const link = `${window.location.origin}/add-app/${appId}`;
    const done = () => {
      setError('');
      setNotice('Share link copied to your clipboard.');
      setTimeout(() => setNotice(''), 4000);
    };
    const fallback = () => {
      const textarea = document.createElement('textarea');
      textarea.value = link;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
        done();
      } catch {
        setNotice('');
        setError(`Could not copy the link. Copy it manually: ${link}`);
      }
      document.body.removeChild(textarea);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(link).then(done).catch(fallback);
    } else {
      fallback();
    }
  };

  // Dry-run compile the current (possibly unsaved) buffer without deploying it,
  // and surface the result: a green notice when clean, or the error code + message
  // in the red banner when not. See the /error-codes docs for what each code means.
  const doCheck = () => {
    setError('');
    setNotice('');
    axios
      .post(`/api/user/${userId}/app/${appId}/check`, code, {
        headers: { 'content-type': 'application/octet-stream' },
      })
      .then((res) => {
        const result = res.data as {
          valid: boolean;
          errorCode?: string;
          message?: string;
          hint?: string;
        };
        if (result.valid) {
          // A clean recompile clears any lingering error banner and the editor's
          // gutter marker from the previous failure.
          setError('');
          setFaultAnnotation(null);
          setClearMarkers((n) => n + 1);
          setNotice('No errors found.');
          setTimeout(() => setNotice(''), 4000);
        } else {
          const message = `${result.errorCode ?? 'Error'}: ${
            result.message ?? 'The bot has errors.'
          }`;
          setError(message);
          setHint({ error: message, text: result.hint });
          setTimeout(() => setError(''), 15000);
        }
      })
      .catch(() => {
        setError('Could not check the bot right now.');
        setTimeout(() => setError(''), 15000);
      });
  };

  const doClean = async () => {
    setError('');
    setNotice('');
    try {
      // Prettier 3's format() returns a Promise — await it before setting the
      // code, otherwise the editor would be filled with "[object Promise]".
      const prettyCode = await prettier.format(code || ' ', {
        parser: 'babel',
        semi: false,
        trailingComma: 'none',
        plugins: [babel, estree],
      });
      setCode(prettyCode);
      setNotice(
        prettyCode === code ? 'Code is already tidy.' : 'Code reformatted.'
      );
      setTimeout(() => setNotice(''), 4000);
    } catch {
      // Leave the code unchanged if it can't be parsed/formatted. Prettier only
      // fails here on a syntax error, so point at Check rather than repeating
      // its parse message in different words.
      setError(
        'Could not reformat. The code has a syntax error. Use Check for errors (Ctrl-Enter) to find it.'
      );
      setTimeout(() => setError(''), 15000);
    }
  };

  return (
    // A flex column filling the content pane: header row on top, then the
    // editor + docked console splitting whatever remains. Sized with flex
    // (not a hard-coded header offset) so the collapsed console bar is
    // always visible at the bottom of the pane, never below the fold.
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <Container
        fluid
        style={{ marginTop: '10px', marginBottom: '10px', flexShrink: 0 }}
      >
        <Row>
          <Col
            style={{
              verticalAlign: 'middle',
              lineHeight: '31px',
              paddingLeft: '0',
            }}
          >
            {app && props.arena && (
              // The app name is this page's title, so give it the heading
              // treatment the rest of the site uses (a semantic h1, sized up)
              // rather than plain body text — kept compact and inline so it
              // shares the toolbar row, and keeping the live team-color tank
              // (more meaningful here than the generic markdown-h1 tank).
              <h1
                style={{
                  margin: 0,
                  fontSize: '1.25em',
                  // Match the site's other headings (Bootstrap's default h1
                  // weight, 500) — the grass-tile markdown h1 uses the same.
                  fontWeight: 500,
                  lineHeight: '31px',
                  // Optical nudge: cap-height text centered in the line box
                  // reads slightly high next to the toolbar buttons.
                  position: 'relative',
                  top: '2px',
                }}
              >
                {props.arena.apps.map((a) => a.id).includes(app.id) && (
                  <img
                    src={
                      '/sprites/tank_' +
                      colors[
                        props.arena.apps.findIndex(
                          (otherApp) => otherApp.id === app.id
                        )
                      ] +
                      '.png'
                    }
                    style={{
                      height: '1em',
                      marginRight: '6px',
                      verticalAlign: 'middle',
                    }}
                  />
                )}
                {titleCase(app?.name)}
              </h1>
            )}
            <SaveIndicator saveState={saveState} />
          </Col>
          <Col style={{ paddingRight: '0' }}>
            <Toolbar
              appName={app?.name ?? ''}
              code={code}
              doDelete={doDelete}
              doShare={doShare}
              isPublic={app?.public ?? false}
              doToggleVisibility={doToggleVisibility}
              doExecute={doExecute}
              doReboot={doReboot}
              doClean={doClean}
              doCheck={doCheck}
              fontSize={fontSize}
              doZoomIn={zoomIn}
              doZoomOut={zoomOut}
              doZoomReset={zoomReset}
            />
          </Col>
        </Row>
      </Container>
      {error && (
        <Alert
          variant="danger"
          style={{
            position: 'absolute',
            width: '90%',
            left: '5%',
            bottom: '10px',
            zIndex: '100',
          }}
        >
          {error}
          {hint?.text && hint.error === error && (
            <div>
              <strong>Hint:</strong> <HintText text={hint.text} />
            </div>
          )}
        </Alert>
      )}
      {notice && (
        <Alert
          variant="success"
          style={{
            position: 'absolute',
            width: '90%',
            left: '5%',
            bottom: '10px',
            zIndex: '100',
          }}
        >
          {notice}
        </Alert>
      )}
      {/* Editor + docked log console share the pane below the header: the
          editor takes whatever the (collapsible) console leaves. */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div style={{ flex: 1, minHeight: 0 }}>
          <Editor
            code={code}
            onChange={(value) => {
              setCode(value);
              // Editing invalidates a prior server fault marker.
              setFaultAnnotation(null);
            }}
            faultAnnotation={faultAnnotation}
            clearMarkersSignal={clearMarkers}
            doExecute={doExecute}
            doReboot={doReboot}
            doClean={doClean}
            doCheck={doCheck}
            fontSize={fontSize}
            doZoomIn={zoomIn}
            doZoomOut={zoomOut}
            doZoomReset={zoomReset}
            height="100%"
          />
        </div>
        {userId && appId && (
          <AppLogsDock
            userId={userId}
            appId={appId}
            arena={props.arena}
            emitter={props.emitter}
            // A fault row click reuses the banner's gutter+scroll path.
            onJumpToLine={(line, message) =>
              setFaultAnnotation({ line, message })
            }
          />
        )}
      </div>
    </div>
  );
}

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
import axios from 'axios';
import FeedbackModal, { appIdFromPath } from '../src/components/feedbackModal';
import FeedbackTab from '../src/page/admin/feedbackTab';

const APP = 'aaaaaaaa-0000-0000-0000-000000000001';

const open = (path = '/learn', signedIn = true) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <FeedbackModal show onHide={() => undefined} signedIn={signedIn} />
    </MemoryRouter>
  );
const type = (text: string) =>
  fireEvent.change(screen.getByLabelText('Your feedback'), {
    target: { value: text },
  });
const sendButton = () =>
  screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;

beforeEach(() => {
  vi.mocked(axios.get).mockReset();
  vi.mocked(axios.post).mockReset();
});
afterEach(cleanup);

describe('appIdFromPath', () => {
  it('finds the app on the editor and public source pages only', () => {
    expect(appIdFromPath(`/user/u1/app/${APP}`)).toBe(APP);
    expect(appIdFromPath(`/app/${APP}`)).toBe(APP);
    expect(appIdFromPath(`/add-app/${APP}`)).toBeNull();
    expect(appIdFromPath('/learn')).toBeNull();
  });
});

describe('FeedbackModal', () => {
  it('sends the form with the context it lists', async () => {
    vi.mocked(axios.post).mockResolvedValue({ data: { id: 'f1' } });
    open(`/user/u1/app/${APP}`);
    expect(screen.getByText(`App ID: ${APP} (not its code)`)).toBeTruthy();
    expect(screen.getByText(`Page: /user/u1/app/${APP}`)).toBeTruthy();
    expect(sendButton().disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('Idea'));
    type('More maps');
    fireEvent.click(sendButton());

    await screen.findByText(/Your feedback has been sent/);
    expect(axios.post).toHaveBeenCalledWith('/api/feedback', {
      kind: 'idea',
      message: 'More maps',
      contactOk: false,
      page: `/user/u1/app/${APP}`,
      appId: APP,
    });
  });

  it('keeps the message when sending fails', async () => {
    vi.mocked(axios.post).mockRejectedValue({ response: { status: 401 } });
    open();
    type('Precious words');
    fireEvent.click(sendButton());
    expect((await screen.findByRole('alert')).textContent).toMatch(/expired/);
    expect(screen.getByDisplayValue('Precious words')).toBeTruthy();
  });

  it('offers an email address when signed out', () => {
    open('/', false);
    expect(screen.queryByLabelText('Your feedback')).toBeNull();
    expect(screen.getByText('Lee@RobocodeJs.com').getAttribute('href')).toMatch(
      /^mailto:/
    );
  });
});

describe('admin FeedbackTab', () => {
  const item = {
    id: 'f1',
    userId: 'u1',
    userName: 'Bob',
    email: null,
    kind: 'bug',
    message: 'It broke',
    contactOk: false,
    page: '/learn',
    appId: null,
    version: '1.2.3',
    userAgent: 'UA/1',
    status: 'new',
    createdTimestamp: new Date().toISOString(),
  };

  it('lists feedback and moves an item to done', async () => {
    let moved = false;
    vi.mocked(axios.get).mockImplementation(async () => ({
      data: {
        status: 'new',
        counts: { new: moved ? 0 : 1, done: moved ? 1 : 0, archived: 0 },
        pageSize: 50,
        items: moved ? [] : [item],
      },
    }));
    vi.mocked(axios.post).mockImplementation(async () => {
      moved = true;
      return { data: { id: 'f1', status: 'done' } };
    });
    render(
      <MemoryRouter initialEntries={['/admin?tab=feedback']}>
        <FeedbackTab />
      </MemoryRouter>
    );
    await screen.findByText('It broke');
    expect(screen.getByText("don't email")).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(screen.queryByText('It broke')).toBeNull());
    expect(axios.post).toHaveBeenCalledWith('/api/admin/feedback/f1/status', {
      status: 'done',
    });
    expect(screen.getByRole('button', { name: 'Done (1)' })).toBeTruthy();
  });
});

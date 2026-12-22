import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => {
  const callbacks = new Set<(event: string, session: { user: { id: string } } | null) => void>();
  return {
    signOut: vi.fn(),
    subscribeToAuth: (
      callback: (event: string, session: { user: { id: string } } | null) => void,
    ) => {
      callbacks.add(callback);
      callback('INITIAL_SESSION', { user: { id: 'owner' } });
      return () => callbacks.delete(callback);
    },
    emit: (event: string, session: { user: { id: string } } | null) => {
      for (const callback of callbacks) callback(event, session);
    },
    getAccessToken: vi.fn(async () => null),
  };
});
const tweetData = vi.hoisted(() => ({
  TWEET_WINDOW_MS: 48 * 60 * 60 * 1000,
  fetchTweets: vi.fn(),
}));

vi.mock('@/shared/auth/neonAuth', () => auth);
const codex = vi.hoisted(() => ({ fetchCodexResets: vi.fn() }));

vi.mock('./data/tweets', () => tweetData);
vi.mock('./fx/data', () => ({
  fetchLatest: async () => [],
  fetchHistory: async () => ({ points: [], aggregation: 'observations' }),
}));
// The card reads codex-resets.com through this client, which has tests of its
// own; this page test is about the layout it draws, not the provider's wire.
vi.mock('@/shared/api/codexResets', () => codex);

import { DashboardPage } from './DashboardPage';
import styles from './DashboardPage.module.css';

const TWEETS = {
  handle: 'thsottiaux',
  tweets: [
    {
      id: '1',
      date: '2026-01-01',
      text: 'post anon',
      isReply: false,
      url: 'https://x.com/a/1',
    },
    {
      id: '2',
      date: '2026-01-02',
      text: 'reply anon',
      isReply: true,
      url: 'https://x.com/a/2',
    },
  ],
};

const RESETS = {
  source: 'codex-resets.com',
  fetchedAt: '2026-09-14T15:00:00Z',
  generatedAt: '2026-09-14T14:59:00Z',
  stale: false,
  latestReset: {
    id: 'reset-2',
    resetType: 'banked',
    announcedAt: '2026-09-12T08:09:17Z',
    text: 'Banked reset landed',
    source: {
      type: 'x_post',
      author: 'thsottiaux',
      url: 'https://x.com/thsottiaux/status/reset-2',
    },
  },
  stats: { total: 53, avgIntervalDays: 6.9, longestIntervalDays: 67.7 },
  resets: [
    {
      id: 'reset-1',
      resetType: 'regular',
      announcedAt: '2026-09-01T04:30:00Z',
      text: 'Regular reset landed',
      source: {
        type: 'x_post',
        author: 'thsottiaux',
        url: 'https://x.com/thsottiaux/status/reset-1',
      },
    },
    {
      id: 'reset-2',
      resetType: 'banked',
      announcedAt: '2026-09-12T08:09:17Z',
      text: 'Banked reset landed',
      source: {
        type: 'x_post',
        author: 'thsottiaux',
        url: 'https://x.com/thsottiaux/status/reset-2',
      },
    },
  ],
};

/**
 * One stub for both endpoints the page talks to.
 *
 * Routing on the URL rather than on call order, because the page fires the
 * tweet query and the refresh poll together and the order between them is not
 * this component's promise to keep.
 */
function stubApi(resets: Response | object = RESETS) {
  const calls: string[] = [];
  tweetData.fetchTweets.mockResolvedValue(
    TWEETS.tweets.map((tweet, index) => ({
      ...tweet,
      date: new Date(Date.now() - (index + 1) * 60 * 60 * 1000).toISOString(),
    })),
  );
  if (resets instanceof Response) {
    codex.fetchCodexResets.mockRejectedValue(new Error(`HTTP ${resets.status}`));
  } else {
    codex.fetchCodexResets.mockResolvedValue(resets);
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return Response.json(TWEETS);
    }),
  );
  return calls;
}

function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const view = render(
    <QueryClientProvider client={client}>
      <DashboardPage />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

beforeEach(() => {
  tweetData.fetchTweets.mockReset();
  codex.fetchCodexResets.mockReset();
});

afterEach(() => {
  focusManager.setFocused(undefined);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps both post columns shaped while the first capture loads', () => {
  stubApi();
  tweetData.fetchTweets.mockReturnValue(new Promise(() => {}));
  const { container } = renderPage();

  expect(screen.getByRole('status', { name: 'Loading posts' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Posts' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Replies' })).toBeInTheDocument();
  expect(container.querySelectorAll('[data-testid="post-skeleton-row"]')).toHaveLength(6);
});

it('separates captured posts and replies with links', async () => {
  stubApi();
  renderPage();

  expect(await screen.findByText('post anon')).toBeInTheDocument();
  expect(screen.getByText('reply anon')).toBeInTheDocument();
  expect(screen.getAllByRole('link', { name: 'Open on X' })).toHaveLength(2);
  expect(screen.getAllByRole('img', { name: '@thsottiaux' })).toHaveLength(2);
});

it('shows a newly captured post with an entry animation after a refresh', async () => {
  stubApi();
  const firstPost = { ...TWEETS.tweets[0], date: new Date().toISOString() };
  const newPost = {
    ...firstPost,
    id: '3',
    text: 'new live post',
    date: new Date(Date.now() + 1_000).toISOString(),
  };
  tweetData.fetchTweets
    .mockResolvedValueOnce([firstPost])
    .mockResolvedValueOnce([newPost, firstPost]);
  const { client } = renderPage();

  const firstArticle = (await screen.findByText('post anon')).closest('article');
  expect(firstArticle).not.toHaveClass(styles.tweetEntering);

  await act(() => client.refetchQueries({ queryKey: ['tweets'] }));

  const newArticle = (await screen.findByText('new live post')).closest('article');
  await waitFor(() => expect(newArticle).toHaveClass(styles.tweetEntering));
  const newSlot = newArticle?.parentElement;
  expect(newSlot).toHaveClass(styles.tweetSlotEntering);
  expect(firstArticle).not.toHaveClass(styles.tweetEntering);
  fireEvent.animationEnd(newSlot!);
  expect(newArticle).toHaveClass(styles.tweetEntering);
  fireEvent.animationEnd(newArticle!);
  await waitFor(() => expect(newArticle).not.toHaveClass(styles.tweetEntering));
  expect(newSlot).not.toHaveClass(styles.tweetSlotEntering);
});

it('animates the first captured post after an empty dashboard', async () => {
  stubApi();
  tweetData.fetchTweets
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ ...TWEETS.tweets[0], date: new Date().toISOString() }]);
  const { client } = renderPage();

  await waitFor(() =>
    expect(screen.queryByRole('status', { name: 'Loading posts' })).not.toBeInTheDocument(),
  );
  expect(screen.queryByRole('article')).not.toBeInTheDocument();
  await act(() => client.refetchQueries({ queryKey: ['tweets'] }));

  const article = (await screen.findByText('post anon')).closest('article');
  expect(article).toHaveClass(styles.tweetEntering);
  expect(article?.parentElement).toHaveClass(styles.tweetSlotEntering);
  await waitFor(() => expect(article).not.toHaveClass(styles.tweetEntering), { timeout: 2_000 });
});

it('renders the live reset summary and calendar alongside the feed', async () => {
  stubApi();
  renderPage();

  const latest = screen.getByRole('heading', { name: 'Latest Codex limit reset' });
  expect(
    latest.compareDocumentPosition(await screen.findByRole('heading', { name: 'Posts' })),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(await screen.findByText('53')).toBeInTheDocument();
  expect(screen.getByText('6.9d')).toBeInTheDocument();
  expect(screen.getByText('67.7d')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Codex reset history' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '1 banked reset on 2026-09-12' })).toBeInTheDocument();
  expect(
    screen.queryByText(/Independent tracker; not affiliated with OpenAI/),
  ).not.toBeInTheDocument();
});

it('keeps reset cards mounted while external data loads', async () => {
  stubApi();
  codex.fetchCodexResets.mockReturnValue(new Promise(() => {}));
  renderPage();

  expect(screen.getByRole('heading', { name: 'Latest Codex limit reset' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Codex reset history' })).toBeInTheDocument();
  expect(screen.getByText('Avg. miracle interval')).toBeInTheDocument();
  expect(
    screen.getByRole('region', { name: 'Latest Codex limit reset' }).closest('[aria-busy]'),
  ).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByText('0d')).not.toBeInTheDocument();
});

it('omits tweets older than 48 hours', async () => {
  stubApi();
  tweetData.fetchTweets.mockResolvedValue([
    { ...TWEETS.tweets[0], date: new Date(Date.now() - 49 * 60 * 60 * 1000).toISOString() },
    { ...TWEETS.tweets[1], date: new Date(Date.now() - 47 * 60 * 60 * 1000).toISOString() },
  ]);
  renderPage();

  expect(await screen.findByText('reply anon')).toBeInTheDocument();
  expect(screen.queryByText('post anon')).not.toBeInTheDocument();
});

it('removes a tweet when the live clock passes 48 hours without refetching', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-02T12:00:00Z'));
  stubApi();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    ['tweets', 'owner', 'thsottiaux'],
    [{ ...TWEETS.tweets[0], date: '2026-09-30T12:00:01Z' }],
  );
  focusManager.setFocused(false);
  renderPage(client);

  expect(screen.getByText('post anon')).toBeInTheDocument();
  await act(async () => {
    vi.advanceTimersByTime(30_000);
  });
  expect(screen.queryByText('post anon')).not.toBeInTheDocument();
  expect(screen.queryByRole('article')).not.toBeInTheDocument();
  expect(tweetData.fetchTweets).not.toHaveBeenCalled();
});

it('polls visible tweets every three seconds and reads immediately on return', async () => {
  vi.useFakeTimers();
  stubApi();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false } },
  });
  renderPage(client);
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  await advance(1);
  expect(tweetData.fetchTweets).toHaveBeenCalledTimes(1);
  await advance(3_000);
  expect(tweetData.fetchTweets).toHaveBeenCalledTimes(2);
  await act(async () => focusManager.setFocused(false));
  await advance(10_000);
  expect(tweetData.fetchTweets).toHaveBeenCalledTimes(2);
  const row = { ...TWEETS.tweets[0], text: 'post while away', date: new Date().toISOString() };
  tweetData.fetchTweets.mockResolvedValue([row]);
  await act(async () => focusManager.setFocused(true));
  await advance(1);
  expect(tweetData.fetchTweets).toHaveBeenCalledTimes(3);
  expect(screen.getByText(row.text)).toBeInTheDocument();
});

it('leaves both tweet lists empty when there are no captures', async () => {
  stubApi();
  tweetData.fetchTweets.mockResolvedValue([]);
  renderPage();

  await waitFor(() =>
    expect(screen.queryByRole('status', { name: 'Loading posts' })).not.toBeInTheDocument(),
  );
  expect(screen.queryByRole('article')).not.toBeInTheDocument();
  expect(screen.queryByText(/Nothing captured yet/)).not.toBeInTheDocument();
});

it.each([
  ['Posts', false, 'No replies in the last 48 hours.'],
  ['Replies', true, 'No posts in the last 48 hours.'],
])('keeps both columns when only %s has tweets', async (_title, isReply, emptyLine) => {
  stubApi();
  tweetData.fetchTweets.mockResolvedValue([
    { ...TWEETS.tweets[0], isReply, date: new Date().toISOString() },
  ]);
  renderPage();

  expect(await screen.findByText('post anon')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Posts' })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Replies' })).toBeInTheDocument();
  expect(screen.queryByText(emptyLine)).not.toBeInTheDocument();
});

it('keeps tweets visible while reset data is unavailable instead of showing zero statistics', async () => {
  stubApi(new Response('unavailable', { status: 503 }));
  renderPage();

  expect(await screen.findByText('post anon')).toBeInTheDocument();
  expect(screen.queryByText(/Codex reset data could not refresh/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/Posts and replies remain available below/i)).not.toBeInTheDocument();
  expect(screen.queryByText('0d')).not.toBeInTheDocument();
});

it('shows cached reset values without an operational warning', async () => {
  stubApi({ ...RESETS, stale: true });
  renderPage();

  expect(await screen.findByText('53')).toBeInTheDocument();
  expect(screen.queryByText(/Could not refresh; showing cached data/i)).not.toBeInTheDocument();
});

it('omits X collector chrome while retaining captured posts', async () => {
  stubApi();
  renderPage();

  expect(await screen.findByText('post anon')).toBeInTheDocument();
  expect(screen.queryByText(/Updated /)).not.toBeInTheDocument();
  expect(screen.queryByText('Never updated')).not.toBeInTheDocument();
  expect(screen.queryByText('X collector is running.')).not.toBeInTheDocument();
  expect(screen.queryByText(/X collector failed/i)).not.toBeInTheDocument();
});

it('keeps the API watcher running when the Dashboard unmounts', () => {
  const calls = stubApi();
  const { unmount } = renderPage();

  unmount();

  expect(calls.some((call) => call.startsWith('DELETE') && call.endsWith('/watch'))).toBe(false);
});

it('retains captured posts when a background refresh fails', async () => {
  stubApi();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderPage(client);
  const post = await screen.findByText('post anon');
  tweetData.fetchTweets.mockRejectedValueOnce(new Error('offline'));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['tweets'] });
  });
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(post).toBeInTheDocument();
});

it('groups USD/PEN above the reset cards and puts posts and replies in the adjacent section', async () => {
  stubApi();
  renderPage();

  const gadget = screen.getByRole('region', { name: 'USD / PEN' });
  const latest = screen.getByRole('heading', { name: 'Latest Codex limit reset' });
  const history = screen.getByRole('heading', { name: 'Codex reset history' });
  const overview = gadget.parentElement!;
  expect(overview).toContainElement(latest);
  expect(overview).toContainElement(history);
  expect(gadget.compareDocumentPosition(latest)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  const feed = screen.getByRole('region', { name: '@thsottiaux' });
  expect(overview.nextElementSibling).toBe(feed);
  expect(feed).toContainElement(await screen.findByRole('heading', { name: 'Posts' }));
  expect(feed).toContainElement(screen.getByRole('heading', { name: 'Replies' }));
});

it('shows the winter clock groups around UTC and keeps a hidden page heading', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T15:04:00Z'));
  stubApi();
  renderPage();

  const title = screen.getByRole('heading', { level: 1, name: 'Dashboard' });
  expect(title).toHaveClass(/srOnly/);
  expect(screen.getByRole('region', { name: 'Dashboard' })).toContainElement(title);
  expect(
    screen.getAllByLabelText(/ \d{2}:\d{2}$/).map((clock) => clock.getAttribute('aria-label')),
  ).toEqual(['PST / PT 07:04', 'PER / EST 10:04', 'UTC 0 15:04', 'ARG / CHI 12:04', 'JST 00:04']);
});

it('does not display a prior owner’s tweets during an account switch', async () => {
  stubApi();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderPage(client);
  expect(await screen.findByText('post anon')).toBeInTheDocument();
  let resolveNext!: (tweets: typeof TWEETS.tweets) => void;
  tweetData.fetchTweets.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveNext = resolve;
      }),
  );
  await act(async () => {
    auth.emit('SIGNED_IN', { user: { id: 'next-owner' } });
  });
  expect(screen.queryByText('post anon')).not.toBeInTheDocument();
  expect(client.getQueryData(['tweets', 'owner', 'thsottiaux'])).toBeUndefined();
  await act(async () => {
    resolveNext([
      {
        ...TWEETS.tweets[0],
        id: 'new-post',
        text: 'next owner post',
        date: new Date().toISOString(),
      },
    ]);
  });
  expect(await screen.findByText('next owner post')).toBeInTheDocument();
});

it('stops polling rejected requests and allows a manual retry', async () => {
  stubApi();
  tweetData.fetchTweets.mockRejectedValueOnce(
    Object.assign(new Error('bad query'), { status: 400 }),
  );
  renderPage();
  expect(await screen.findByText(/Posts unavailable .*400/)).toBeVisible();
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(tweetData.fetchTweets).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('post anon')).toBeVisible();
});

it('automatically recovers after the first tweet read fails', async () => {
  stubApi();
  tweetData.fetchTweets.mockRejectedValueOnce(new Error('offline'));
  renderPage();
  await waitFor(() => expect(tweetData.fetchTweets).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('button', { name: /retry tweets/i })).not.toBeInTheDocument();
  expect(await screen.findByText('post anon')).toBeInTheDocument();
});

it('retains tweets across ordinary dashboard navigation', async () => {
  codex.fetchCodexResets.mockResolvedValue(RESETS);
  tweetData.fetchTweets.mockResolvedValue([]);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  const tree = (
    <QueryClientProvider client={client}>
      <DashboardPage />
    </QueryClientProvider>
  );
  const first = render(tree);
  await waitFor(() => expect(client.getQueryData(['tweets', 'owner', 'thsottiaux'])).toEqual([]));
  first.unmount();
  expect(client.getQueryData(['tweets', 'owner', 'thsottiaux'])).toEqual([]);
  const second = render(tree);
  await waitFor(() => expect(tweetData.fetchTweets).toHaveBeenCalledTimes(1));
  second.unmount();
  client.clear();
});

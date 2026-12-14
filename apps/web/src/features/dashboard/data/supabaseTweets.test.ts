// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

const { from, channel, removeChannel, limit, order, eq, gte, on } = vi.hoisted(() => {
  const mockedLimit = vi.fn();
  const mockedOrder = vi.fn(() => ({ limit: mockedLimit }));
  const mockedGte = vi.fn(() => ({ order: mockedOrder }));
  const mockedEq = vi.fn(() => ({ gte: mockedGte }));
  const mockedSelect = vi.fn(() => ({ eq: mockedEq }));
  const mockedFrom = vi.fn(() => ({ select: mockedSelect }));
  const mockedSubscribe = vi.fn(() => ({ id: 'tweets' }));
  const mockedOn = vi.fn(() => ({ subscribe: mockedSubscribe }));
  return {
    from: mockedFrom,
    channel: vi.fn(() => ({ on: mockedOn })),
    removeChannel: vi.fn(),
    limit: mockedLimit,
    order: mockedOrder,
    eq: mockedEq,
    gte: mockedGte,
    on: mockedOn,
  };
});

vi.mock('@/shared/supabase/client', () => ({ supabase: { from, channel, removeChannel } }));

import { fetchTweets, subscribeTweets } from './supabaseTweets';

afterEach(() => vi.clearAllMocks());

describe('dashboard tweet data', () => {
  it('reads newest owner-visible tweet rows for the configured handle', async () => {
    limit.mockResolvedValue({
      data: [
        {
          post_id: 'post-1',
          posted_at: '2026-09-18T10:00:00Z',
          payload: { text: 'stored post', is_reply: false, url: 'https://x.com/a/1' },
        },
      ],
      error: null,
    });

    await expect(fetchTweets('thsottiaux', new Date('2026-09-20T10:00:00Z'))).resolves.toEqual([
      {
        id: 'post-1',
        date: '2026-09-18T10:00:00Z',
        text: 'stored post',
        isReply: false,
        url: 'https://x.com/a/1',
      },
    ]);
    expect(from).toHaveBeenCalledWith('tweet_posts');
    expect(eq).toHaveBeenCalledWith('handle', 'thsottiaux');
    expect(gte).toHaveBeenCalledWith('posted_at', '2026-09-18T10:00:00.000Z');
    expect(order).toHaveBeenCalledWith('posted_at', { ascending: false });
    expect(limit).toHaveBeenCalledWith(500);
  });

  it('shows encoded characters from stored tweets as text', async () => {
    limit.mockResolvedValue({
      data: [
        {
          post_id: 'post-2',
          posted_at: '2026-09-20T09:00:00Z',
          payload: {
            text: 'Day 24/ Text your dot with &lt;INSERT WILD REQUEST&gt; &amp; enjoy &#128161; &mdash; &constructor; <script>alert(1)</script>',
            is_reply: false,
            first_seen_sources: [
              'https://codex-reset.com/api/feed',
              'https://codexresets.net/api/v1/posts',
            ],
            url: 'https://x.com/a/2',
          },
        },
      ],
      error: null,
    });

    const tweets = await fetchTweets('thsottiaux', new Date('2026-09-20T10:00:00Z'));
    expect(tweets[0]?.firstSeenSources).toEqual(['Codex Reset', 'CodexResets.net']);
    expect(tweets[0]?.text).toBe(
      'Day 24/ Text your dot with <INSERT WILD REQUEST> & enjoy 💡 — &constructor; <script>alert(1)</script>',
    );
  });

  it('subscribes to inserts for this handle and removes its channel', () => {
    const onInsert = vi.fn();
    const close = subscribeTweets('thsottiaux', onInsert);

    expect(channel).toHaveBeenCalledWith('tweets:thsottiaux');
    expect(on).toHaveBeenCalledWith(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'tweet_posts', filter: 'handle=eq.thsottiaux' },
      onInsert,
    );
    close();
    expect(removeChannel).toHaveBeenCalledWith({ id: 'tweets' });
  });
});

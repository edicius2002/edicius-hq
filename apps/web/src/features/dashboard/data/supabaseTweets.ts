import { supabase } from '@/shared/supabase/client';
import { isNeonBackend } from '@/shared/backend';
import type { Database, Json } from '@/shared/supabase/database.types';

export const TWEET_WINDOW_MS = 48 * 60 * 60 * 1000;

export type Tweet = {
  id: string;
  date: string;
  text: string;
  isReply: boolean;
  url: string;
  firstSeenSources?: string[];
};

const sourceNames = new Map([
  ['https://codex-reset.com/api/feed', 'Codex Reset'],
  ['https://www.codexreset-news.com/api/v1/tibo/history', 'Codex Reset News'],
  ['https://codexresets.net/api/v1/posts', 'CodexResets.net'],
  ['https://github.com/PengZoneLab/thsottiaux-Tibo-x-monitor', 'PengZoneLab'],
]);

type TweetRow = Pick<
  Database['public']['Tables']['tweet_posts']['Row'],
  'post_id' | 'posted_at' | 'payload'
>;

function decodeTweetText(text: string): string {
  const decoder = document.createElement('textarea');
  return text.replace(/&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]+);/gi, (entity) => {
    decoder.innerHTML = entity;
    return decoder.value;
  });
}

function tweetFromRow(postId: string, postedAt: string, payload: Json): Tweet {
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  return {
    id: postId,
    date: postedAt,
    text: typeof value.text === 'string' ? decodeTweetText(value.text) : '',
    isReply: value.is_reply === true,
    firstSeenSources: Array.isArray(value.first_seen_sources)
      ? value.first_seen_sources.flatMap((source) =>
          typeof source === 'string' ? (sourceNames.get(source) ?? []) : [],
        )
      : undefined,
    url: typeof value.url === 'string' ? value.url : `https://x.com/i/status/${postId}`,
  };
}

export async function fetchTweets(
  handle: string,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<Tweet[]> {
  let request = supabase
    .from('tweet_posts')
    .select('post_id, posted_at, payload')
    .eq('handle', handle)
    .gte('posted_at', new Date(now.getTime() - TWEET_WINDOW_MS).toISOString())
    .order('posted_at', { ascending: false })
    .limit(500);
  if (signal) request = request.abortSignal(signal);
  const { data, error } = await request;
  if (error) throw error;
  return (data ?? []).map((row: TweetRow) => tweetFromRow(row.post_id, row.posted_at, row.payload));
}

export function subscribeTweets(handle: string, onInsert: () => void): () => void {
  if (isNeonBackend) return () => {};
  const channel = supabase
    .channel(`tweets:${handle}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'tweet_posts', filter: `handle=eq.${handle}` },
      onInsert,
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(channel);
  };
}

/**
 * Cloudflare Worker: Spotify Now Playing / Recently Played Proxy
 *
 * Gerekli Secrets (Cloudflare Dashboard > Worker > Settings > Variables and Secrets):
 * - SPOTIFY_CLIENT_ID
 * - SPOTIFY_CLIENT_SECRET
 * - SPOTIFY_REFRESH_TOKEN
 */

const TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
const NOW_PLAYING_ENDPOINT = 'https://api.spotify.com/v1/me/player/currently-playing';
const RECENTLY_PLAYED_ENDPOINT = 'https://api.spotify.com/v1/me/player/recently-played?limit=1';

let cachedAccessToken = null;
let tokenExpiresAt = 0;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'public, max-age=15',
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

async function getAccessToken(env, forceRefresh = false) {
  if (!forceRefresh && cachedAccessToken && Date.now() < tokenExpiresAt - 60_000) {
    return cachedAccessToken;
  }

  const basic = btoa(`${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`);
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: env.SPOTIFY_REFRESH_TOKEN,
    }),
  });

  if (!res.ok) {
    cachedAccessToken = null;
    tokenExpiresAt = 0;
    throw new Error(`Spotify token error: ${res.status}`);
  }

  const data = await res.json();
  cachedAccessToken = data.access_token;
  tokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  return cachedAccessToken;
}

async function spotifyFetch(url, env) {
  let token = await getAccessToken(env);
  let res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status === 401) {
    token = await getAccessToken(env, true);
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  return res;
}

function formatTrack(track, isPlaying) {
  const images = track.album?.images || [];
  const image = images[1]?.url || images[0]?.url || '';

  return {
    name: track.name,
    artist: (track.artists || []).map((a) => a.name).join(', '),
    album: track.album?.name || '',
    image,
    isPlaying,
    url: track.external_urls?.spotify || 'https://open.spotify.com',
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET || !env.SPOTIFY_REFRESH_TOKEN) {
      return jsonResponse(
        {
          error: 'Configuration missing',
          message:
            'Lütfen Cloudflare Worker ayarlarından SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET ve SPOTIFY_REFRESH_TOKEN secretlarını tanımlayın.',
        },
        500
      );
    }

    try {
      // 1. Önce şu an çalan şarkıyı kontrol et
      const nowRes = await spotifyFetch(NOW_PLAYING_ENDPOINT, env);

      if (nowRes.status === 200) {
        const nowData = await nowRes.json();
        if (nowData?.item && nowData.currently_playing_type === 'track') {
          return jsonResponse(formatTrack(nowData.item, Boolean(nowData.is_playing)));
        }
      } else if (nowRes.status !== 204) {
        throw new Error(`Currently playing API error: ${nowRes.status}`);
      }

      // 2. Çalan şarkı yoksa (veya reklam/podcast ise) son dinlenen şarkıyı getir
      const recentRes = await spotifyFetch(RECENTLY_PLAYED_ENDPOINT, env);
      if (!recentRes.ok) {
        throw new Error(`Recently played API error: ${recentRes.status}`);
      }

      const recentData = await recentRes.json();
      const lastTrack = recentData.items?.[0]?.track;

      if (!lastTrack) {
        return jsonResponse({ error: 'No track found' }, 404);
      }

      return jsonResponse(formatTrack(lastTrack, false));
    } catch (err) {
      return jsonResponse({ error: 'Fetch error', message: err.message }, 500);
    }
  },
};

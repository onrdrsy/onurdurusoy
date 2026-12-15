/**
 * Cloudflare Worker: Spotify Now Playing & Anonim Ziyaretçi İstatistikleri
 *
 * Gerekli Secrets (Cloudflare Dashboard > Worker > Settings > Variables and Secrets):
 * - SPOTIFY_CLIENT_ID
 * - SPOTIFY_CLIENT_SECRET
 * - SPOTIFY_REFRESH_TOKEN
 * - STATS_KEY (özel /stats görünümü için)
 *
 * Gerekli KV Binding:
 * - STATS_KV (durusoy-stats)
 */

const TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
const NOW_PLAYING_ENDPOINT = 'https://api.spotify.com/v1/me/player/currently-playing';
const RECENTLY_PLAYED_ENDPOINT = 'https://api.spotify.com/v1/me/player/recently-played?limit=10';

const ALLOWED_HIT_ORIGINS = new Set(['https://durusoy.tr', 'https://www.durusoy.tr']);
const DAILY_WRITE_CAP = 400; // Free tier (1000/gün) için kod içi güvenlik freni
const STATS_TTL_SECONDS = 60 * 60 * 24 * 180; // 180 gün sonra otomatik temizlenir

let cachedAccessToken = null;
let tokenExpiresAt = 0;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'public, max-age=15',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function getIstanbulDateKey(offsetDays = 0) {
  const trNow = new Date(Date.now() + 3 * 60 * 60 * 1000 - offsetDays * 86400000);
  return trNow.toISOString().slice(0, 10);
}

function classifySource(ref) {
  if (!ref || typeof ref !== 'string') return 'direct';
  let host = '';
  try {
    host = new URL(ref).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'direct';
  }
  if (!host || host === 'durusoy.tr' || host === 'onurdurusoy.tr') return 'direct';
  if (host.includes('instagram.com') || host === 'l.instagram.com') return 'instagram';
  if (host.includes('linkedin.com') || host === 'lnkd.in') return 'linkedin';
  if (host === 't.co' || host.includes('twitter.com') || host.includes('x.com')) return 'x';
  if (host.includes('google.')) return 'google';
  if (host.includes('github.com')) return 'github';
  if (host.includes('whatsapp.com')) return 'whatsapp';
  return 'other';
}

function classifyDevice(ua) {
  const s = (ua || '').toLowerCase();
  if (/iphone|ipad|ipod|android|mobile|instagram/.test(s)) return 'mobile';
  return 'desktop';
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

async function handleHit(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!ALLOWED_HIT_ORIGINS.has(origin)) {
    return jsonResponse({ error: 'Forbidden' }, 403, { 'Cache-Control': 'no-store' });
  }

  if (!env.STATS_KV) {
    return jsonResponse({ ok: false, reason: 'kv_not_bound' }, 200, { 'Cache-Control': 'no-store' });
  }

  let ref = '';
  try {
    const body = await request.json();
    if (body && typeof body.ref === 'string') ref = body.ref.slice(0, 300);
  } catch {
    // Boş gövde olabilir
  }

  const dateKey = getIstanbulDateKey(0);
  const kvKey = `day:${dateKey}`;

  const current = (await env.STATS_KV.get(kvKey, 'json')) || {
    visits: 0,
    sources: {},
    devices: {},
    countries: {},
  };

  if (current.visits >= DAILY_WRITE_CAP) {
    return jsonResponse({ ok: true, capped: true }, 200, { 'Cache-Control': 'no-store' });
  }

  const source = classifySource(ref);
  const device = classifyDevice(request.headers.get('User-Agent'));
  const country = (request.cf?.country || 'XX').toUpperCase().slice(0, 2);

  current.visits += 1;
  current.sources[source] = (current.sources[source] || 0) + 1;
  current.devices[device] = (current.devices[device] || 0) + 1;
  current.countries[country] = (current.countries[country] || 0) + 1;

  await env.STATS_KV.put(kvKey, JSON.stringify(current), {
    expirationTtl: STATS_TTL_SECONDS,
  });

  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Cache-Control': 'no-store',
    },
  });
}

function renderStatsHtml(summary) {
  const renderBreakdown = (obj) => {
    const entries = Object.entries(obj).sort((a, b) => b[1] - a[1]);
    if (entries.length === 0) return '<p class="muted">Henüz veri yok</p>';
    const max = entries[0][1] || 1;
    return entries
      .map(([k, v]) => {
        const pct = Math.round((v / max) * 100);
        return `<div class="bar-row">
          <div class="bar-label"><span>${escapeHtml(k)}</span><span class="num">${v}</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        </div>`;
      })
      .join('');
  };

  const dayRows = summary.days
    .map(
      (d) => `<tr>
        <td>${escapeHtml(d.date)}</td>
        <td class="num">${d.visits}</td>
        <td class="muted">${escapeHtml(
          Object.entries(d.sources)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}:${v}`)
            .join(', ') || '-'
        )}</td>
      </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>durusoy.tr istatistikler</title>
<style>
  :root { --bg:#111; --card:#191919; --border:#272727; --ink:#eaeae6; --muted:#888; --bar:#eaeae6; }
  * { box-sizing:border-box; }
  body { margin:0; padding:32px 16px; background:var(--bg); color:var(--ink); font-family:system-ui,-apple-system,sans-serif; }
  .wrap { max-width:640px; margin:0 auto; }
  h1 { font-size:20px; font-weight:500; margin:0 0 4px; }
  .sub { font-size:12px; color:var(--muted); margin:0 0 24px; }
  .grid { display:grid; grid-template-columns:repeat(3,1fr); gap:12px; margin-bottom:20px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:16px; margin-bottom:14px; }
  .stat-label { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em; }
  .stat-val { font-size:28px; font-weight:600; margin-top:6px; font-variant-numeric:tabular-nums; }
  h2 { font-size:13px; font-weight:500; margin:0 0 12px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em; }
  .cols { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
  .bar-row { margin-bottom:10px; }
  .bar-label { display:flex; justify-content:space-between; font-size:13px; margin-bottom:4px; }
  .bar-track { height:4px; background:#262626; border-radius:99px; overflow:hidden; }
  .bar-fill { height:100%; background:var(--bar); border-radius:99px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--border); }
  th { font-size:11px; color:var(--muted); text-transform:uppercase; font-weight:500; }
  .num { font-variant-numeric:tabular-nums; text-align:right; }
  .muted { color:var(--muted); font-size:12px; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>durusoy.tr ziyaretler</h1>
    <p class="sub">Çerezsiz, IP kayıtsız anonim sayaç (son ${summary.rangeDays} gün)</p>
    <div class="grid">
      <div class="card"><div class="stat-label">Bugün</div><div class="stat-val">${summary.today}</div></div>
      <div class="card"><div class="stat-label">Son 7 Gün</div><div class="stat-val">${summary.last7}</div></div>
      <div class="card"><div class="stat-label">Son ${summary.rangeDays} Gün</div><div class="stat-val">${summary.total}</div></div>
    </div>
    <div class="cols">
      <div class="card"><h2>Kaynaklar</h2>${renderBreakdown(summary.sources)}</div>
      <div class="card"><h2>Cihazlar</h2>${renderBreakdown(summary.devices)}</div>
      <div class="card"><h2>Ülkeler</h2>${renderBreakdown(summary.countries)}</div>
    </div>
    <div class="card">
      <h2>Günlük Döküm</h2>
      <table>
        <thead><tr><th>Tarih</th><th class="num">Ziyaret</th><th>Kaynaklar</th></tr></thead>
        <tbody>${dayRows}</tbody>
      </table>
    </div>
  </div>
</body>
</html>`;
}

async function handleStats(request, env) {
  const url = new URL(request.url);
  const authHeader = request.headers.get('Authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const providedKey = url.searchParams.get('key') || bearer;

  if (!env.STATS_KEY || !safeEqual(providedKey, env.STATS_KEY)) {
    return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }

  if (!env.STATS_KV) {
    return jsonResponse({ error: 'STATS_KV binding missing' }, 500, { 'Cache-Control': 'no-store' });
  }

  const requestedDays = parseInt(url.searchParams.get('days') || '14', 10);
  const rangeDays = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), 60) : 14;

  const dateKeys = Array.from({ length: rangeDays }, (_, i) => getIstanbulDateKey(i));
  const records = await Promise.all(
    dateKeys.map((d) => env.STATS_KV.get(`day:${d}`, 'json'))
  );

  const sources = {};
  const devices = {};
  const countries = {};
  let total = 0;
  let last7 = 0;
  let today = 0;

  const days = dateKeys.map((date, idx) => {
    const rec = records[idx] || { visits: 0, sources: {}, devices: {}, countries: {} };
    total += rec.visits || 0;
    if (idx === 0) today = rec.visits || 0;
    if (idx < 7) last7 += rec.visits || 0;

    for (const [k, v] of Object.entries(rec.sources || {})) sources[k] = (sources[k] || 0) + v;
    for (const [k, v] of Object.entries(rec.devices || {})) devices[k] = (devices[k] || 0) + v;
    for (const [k, v] of Object.entries(rec.countries || {})) countries[k] = (countries[k] || 0) + v;

    return { date, visits: rec.visits || 0, sources: rec.sources || {}, devices: rec.devices || {}, countries: rec.countries || {} };
  });

  const summary = { rangeDays, today, last7, total, sources, devices, countries, days };

  if (url.searchParams.get('format') === 'json') {
    return jsonResponse(summary, 200, {
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    });
  }

  return new Response(renderStatsHtml(summary), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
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

function pickImage(track) {
  const images = track?.album?.images || [];
  return images[1]?.url || images[0]?.url || '';
}

function formatTrack(track, { isPlaying = false, progressMs = null, playedAt = null } = {}) {
  return {
    id: track.id || null,
    name: track.name,
    artist: (track.artists || []).map((a) => a.name).join(', '),
    album: track.album?.name || '',
    image: pickImage(track),
    isPlaying,
    progressMs: typeof progressMs === 'number' ? progressMs : null,
    durationMs: typeof track.duration_ms === 'number' ? track.duration_ms : null,
    playedAt,
    url: track.external_urls?.spotify || 'https://open.spotify.com',
  };
}

function buildRecentList(items, excludeTrackId, limit = 5) {
  const seen = new Set();
  if (excludeTrackId) seen.add(excludeTrackId);

  const recent = [];
  for (const item of items || []) {
    const track = item?.track;
    if (!track || !track.name) continue;
    const key = track.id || `${track.name}::${track.artists?.[0]?.name || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    recent.push({
      name: track.name,
      artist: (track.artists || []).map((a) => a.name).join(', '),
      image: pickImage(track),
      url: track.external_urls?.spotify || 'https://open.spotify.com',
      playedAt: item.played_at || null,
    });

    if (recent.length >= limit) break;
  }

  return recent;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === '/hit' && request.method === 'POST') {
      return handleHit(request, env);
    }

    if (url.pathname === '/stats' && request.method === 'GET') {
      return handleStats(request, env);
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
      const [nowRes, recentRes] = await Promise.all([
        spotifyFetch(NOW_PLAYING_ENDPOINT, env),
        spotifyFetch(RECENTLY_PLAYED_ENDPOINT, env),
      ]);

      let recentItems = [];
      if (recentRes.ok) {
        const recentData = await recentRes.json();
        recentItems = recentData.items || [];
      }

      let primary = null;

      if (nowRes.status === 200) {
        const nowData = await nowRes.json();
        if (nowData?.item && nowData.currently_playing_type === 'track') {
          primary = formatTrack(nowData.item, {
            isPlaying: Boolean(nowData.is_playing),
            progressMs: nowData.progress_ms,
          });
        }
      } else if (nowRes.status !== 204) {
        throw new Error(`Currently playing API error: ${nowRes.status}`);
      }

      if (!primary) {
        if (!recentRes.ok) {
          throw new Error(`Recently played API error: ${recentRes.status}`);
        }
        const lastItem = recentItems[0];
        if (!lastItem?.track) {
          return jsonResponse({ error: 'No track found' }, 404);
        }
        primary = formatTrack(lastItem.track, {
          isPlaying: false,
          playedAt: lastItem.played_at || null,
        });
      }

      const recent = buildRecentList(recentItems, primary.id, 5);
      const { id, ...publicPrimary } = primary;

      return jsonResponse({
        ...publicPrimary,
        fetchedAt: Date.now(),
        recent,
      });
    } catch (err) {
      return jsonResponse({ error: 'Fetch error', message: err.message }, 500);
    }
  },
};

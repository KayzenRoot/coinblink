// CB-M07-P1-SOCIAL-PUBLISH-001: send the reviewed plan to Instagram, TikTok and X.
//
// The token is decrypted inside one request and never logged or rendered. A
// network without an approved app, a stored token or a publishable media URL
// answers `not_configured`/`no_media` and makes no external call, so the queue
// stays a dry-run and nothing breaks. X posts send automatically on the
// auto-publish tick; Instagram and TikTok stay owner-triggered.
import { getSetting } from '../CB-M05/p1-production/settings.mjs';
import { readSocialToken, updateSocialToken } from './token-vault.mjs';
import { refreshToken } from './tiktok-oauth.mjs';
import { refreshXToken } from './x-oauth.mjs';
import { MAX_PER_DAY, SOCIAL_NETWORKS, X_POST_LIMIT, utcDay } from './social-queue.mjs';

export const IG_GRAPH_URL = 'https://graph.facebook.com/v21.0';
export const TT_PUBLISH_INIT_URL = 'https://open.tiktokapis.com/v2/post/publish/video/init/';
export const TT_PUBLISH_STATUS_URL = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';
export const X_TWEETS_URL = 'https://api.x.com/2/tweets';
export const IG_DEFAULT_MEDIA_PATH = '/brand/og-image.jpg';
export const DETAIL_LIMIT = 240;
// An app that has not passed TikTok's audit can only publish as private.
export const TT_PRIVACY = 'SELF_ONLY';
const TERMINAL = /^(?:instagram|tiktok|x):(?:failed|error|sent|media|published|tweet):/u;

function clip(value) {
  const text = String(value ?? '');
  return text.length <= DETAIL_LIMIT ? text : text.slice(0, DETAIL_LIMIT - 1) + '…';
}

function errorCode(payload) {
  const code = payload?.error?.code ?? payload?.error?.type ?? payload?.error?.error_code;
  return typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/u.test(code) ? code : 'unknown';
}

/** A row that already reached a terminal state for the day is not retried. */
export function isTerminalDetail(detail) {
  return TERMINAL.test(String(detail ?? ''));
}

/** `network:publish:<id>:<status>` keeps an in-flight TikTok publish resumable. */
export function parseInFlight(detail) {
  const match = /^tiktok:publish:([A-Za-z0-9_-]{4,64})(?::|$)/u.exec(String(detail ?? ''));
  return match === null ? null : match[1];
}

/**
 * Instagram publishing needs a public JPEG. The brand card is the reviewed
 * default; the owner can point at another asset in Settings.
 */
export async function instagramMediaUrl({ db, secret, env, origin }) {
  const configured = await getSetting({ db, secret, env, key: 'M07_IG_MEDIA_URL' });
  const value = typeof configured === 'string' ? configured.trim() : '';
  if (value !== '') return value;
  const base = String(origin ?? '').replace(/\/$/u, '');
  return base === '' ? '' : base + IG_DEFAULT_MEDIA_PATH;
}

/** TikTok publishing needs a public video. Without one the network stays idle. */
export async function tiktokVideoUrl({ db, secret, env }) {
  const configured = await getSetting({ db, secret, env, key: 'M07_TIKTOK_VIDEO_URL' });
  const value = typeof configured === 'string' ? configured.trim() : '';
  return /^https:\/\/[^\s<>"]{4,400}$/u.test(value) ? value : '';
}

/**
 * Refreshes an expiring token for one network and seals the new pair. The
 * per-network part is only which credentials to read and which exchange to
 * call; the seal-and-return flow is shared. Returns the access token to use,
 * or null when the account has to be connected again.
 */
async function refreshAccess({ db, secret, env = {}, token, fetchImpl, nowMs, provider, idKey, secretKey, refresh }) {
  if (typeof token?.refreshToken !== "string" || token.refreshToken === "") return null;
  const clientId = await getSetting({ db, secret, env, key: idKey });
  const clientSecret = await getSetting({ db, secret, env, key: secretKey });
  if (typeof clientId !== "string" || typeof clientSecret !== "string") return null;
  try {
    const next = await refresh({ fetchImpl, clientId, clientSecret, refreshToken: token.refreshToken });
    await updateSocialToken({
      db, secret, provider, accountId: token.accountId, token: next, nowMs,
    });
    return next.accessToken;
  } catch {
    return null;
  }
}

/** Refreshes an expiring TikTok token and seals the new pair. */
export async function refreshTiktokAccess({ db, secret, env = {}, token, fetchImpl, nowMs = Date.now() }) {
  return refreshAccess({
    db, secret, env, token, fetchImpl, nowMs, provider: "tiktok",
    idKey: "TIKTOK_CLIENT_KEY", secretKey: "TIKTOK_CLIENT_SECRET",
    refresh: ({ clientId, clientSecret, refreshToken: current }) => refreshToken({
      fetchImpl, clientKey: clientId, clientSecret, refreshToken: current,
    }),
  });
}

/**
 * Refreshes an expiring X token and seals the new pair. X access tokens live
 * 2 hours, so posting without this would stop working the same day.
 */
export async function refreshXAccess({ db, secret, env = {}, token, fetchImpl, nowMs = Date.now() }) {
  return refreshAccess({
    db, secret, env, token, fetchImpl, nowMs, provider: "x",
    idKey: "X_CLIENT_ID", secretKey: "X_CLIENT_SECRET", refresh: refreshXToken,
  });
}

/** Creates the media container and publishes it. Returns the media id. */
export async function publishInstagramPhoto({
  fetchImpl = globalThis.fetch, igUserId, accessToken, imageUrl, caption,
}) {
  for (const [name, value] of Object.entries({ igUserId, accessToken, imageUrl })) {
    if (typeof value !== 'string' || value === '') throw new TypeError(name + ' is required');
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const create = await fetchImpl(IG_GRAPH_URL + '/' + igUserId + '/media', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ image_url: imageUrl, caption: String(caption ?? ''), access_token: accessToken }),
  });
  if (!create.ok) throw new Error('Instagram container failed with status ' + create.status);
  const container = await create.json();
  if (typeof container?.id !== 'string' || container.id === '') {
    throw new Error('Instagram container response had no id');
  }
  const publish = await fetchImpl(IG_GRAPH_URL + '/' + igUserId + '/media_publish', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ creation_id: container.id, access_token: accessToken }),
  });
  if (!publish.ok) throw new Error('Instagram publish failed with status ' + publish.status);
  const payload = await publish.json();
  if (typeof payload?.id !== 'string' || payload.id === '') {
    throw new Error('Instagram publish response had no id');
  }
  return payload.id;
}

/** Starts a PULL_FROM_URL publish. Returns the TikTok publish id. */
export async function startTiktokPublish({
  fetchImpl = globalThis.fetch, accessToken, videoUrl, caption,
}) {
  for (const [name, value] of Object.entries({ accessToken, videoUrl })) {
    if (typeof value !== 'string' || value === '') throw new TypeError(name + ' is required');
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const response = await fetchImpl(TT_PUBLISH_INIT_URL, {
    method: 'POST',
    headers: {
      authorization: "Bearer " + accessToken,
      'content-type': 'application/json; charset=UTF-8',
      accept: 'application/json',
    },
    body: JSON.stringify({
      post_info: {
        title: String(caption ?? '').slice(0, 2200),
        privacy_level: TT_PRIVACY,
        disable_comment: false,
        disable_duet: false,
        disable_stitch: false,
      },
      source_info: { source: 'PULL_FROM_URL', video_url: videoUrl },
    }),
  });
  if (!response.ok) throw new Error('TikTok publish init failed with status ' + response.status);
  const payload = await response.json();
  const publishId = payload?.data?.publish_id;
  if (typeof publishId !== 'string' || publishId === '') {
    throw new Error('TikTok publish init failed with ' + errorCode(payload));
  }
  return Object.freeze({
    publishId,
    status: typeof payload?.data?.status === 'string' ? payload.data.status : 'PROCESSING_UPLOAD',
  });
}

/** Reads the publish status. Returns the provider status string. */
export async function readTiktokPublish({ fetchImpl = globalThis.fetch, accessToken, publishId }) {
  for (const [name, value] of Object.entries({ accessToken, publishId })) {
    if (typeof value !== 'string' || value === '') throw new TypeError(name + ' is required');
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const response = await fetchImpl(TT_PUBLISH_STATUS_URL, {
    method: 'POST',
    headers: {
      authorization: "Bearer " + accessToken,
      'content-type': 'application/json; charset=UTF-8',
      accept: 'application/json',
    },
    body: JSON.stringify({ publish_id: publishId }),
  });
  if (!response.ok) throw new Error('TikTok publish status failed with status ' + response.status);
  const payload = await response.json();
  const status = payload?.data?.status;
  if (typeof status !== 'string' || status === '') {
    throw new Error('TikTok publish status failed with ' + errorCode(payload));
  }
  return status;
}

/**
 * Creates one post on X. The text is validated here so an over-long post never
 * reaches the API: the free tier allows 280 characters per post. Returns the
 * tweet id. Error messages carry only the status, never the token or the text.
 */
export async function publishXPost({ fetchImpl = globalThis.fetch, accessToken, text }) {
  if (typeof accessToken !== 'string' || accessToken === '') throw new TypeError('accessToken is required');
  if (typeof text !== 'string' || text.trim() === '') throw new TypeError('text is required');
  if ([...text].length > X_POST_LIMIT) throw new TypeError('text exceeds the X post limit');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const response = await fetchImpl(X_TWEETS_URL, {
    method: 'POST',
    headers: {
      authorization: "Bearer " + accessToken,
      'content-type': 'application/json; charset=UTF-8',
      accept: 'application/json',
    },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error('X post failed with status ' + response.status);
  const payload = await response.json();
  const id = payload?.data?.id;
  if (typeof id !== 'string' || id === '') {
    throw new Error('X post response had no id');
  }
  return id;
}

async function markSent({ db, id, nowMs, detail }) {
  const result = await db.prepare(
    "UPDATE cms_social_queue SET status='sent',sent_at=?,detail=? WHERE id=? AND status='planned'",
  ).bind(Math.floor(nowMs / 1000), clip(detail), id).run();
  return result?.meta?.changes === 1;
}

async function markDetail({ db, id, detail }) {
  try {
    await db.prepare('UPDATE cms_social_queue SET detail=? WHERE id=?').bind(clip(detail), id).run();
  } catch {
    // The reason is diagnostic; a failed write must not stop the other network.
  }
}

function emptyResult(network) {
  return { network, status: 'idle', sent: 0, failed: 0, skipped: 0 };
}

/** A network that cannot send returns an explained status and never calls out. */
function blocked(network, status) {
  return Object.freeze({ ...emptyResult(network), status });
}

async function mediaFor({ db, secret, env, network, origin }) {
  // X posts are text-only; there is no media to resolve.
  if (network === 'x') return 'text-only';
  return network === 'instagram'
    ? instagramMediaUrl({ db, secret, env, origin })
    : tiktokVideoUrl({ db, secret, env });
}

/** The access token to send with, or null when the account must reconnect. */
async function accessTokenFor({ db, secret, env, network, token, nowMs, fetchImpl }) {
  const expiring = token.expiresAt !== null && token.expiresAt <= Math.floor(nowMs / 1000) + 120;
  if (!expiring) return token.accessToken;
  if (network === 'tiktok') return refreshTiktokAccess({ db, secret, env, token, fetchImpl, nowMs });
  if (network === 'x') return refreshXAccess({ db, secret, env, token, fetchImpl, nowMs });
  return token.accessToken;
}

function failureDetail(network, error, slug) {
  const reason = /status (\d{3})/u.exec(error?.message ?? '');
  return network + ':error:' + (reason?.[1] ?? 'network') + ':' + slug;
}

/**
 * An X failure is retryable only while it looks transient: a rate limit, a
 * provider 5xx or a network error keeps the row planned for the next tick
 * (`x:retry:…`, not terminal). Anything else — a rejected post, an expired
 * grant, an invalid text — is terminal (`x:error:…`) and waits for the owner.
 */
function xFailureDetail(error, slug) {
  if (error instanceof TypeError) return 'x:error:invalid:' + slug;
  const match = /status (\d{3})/u.exec(error?.message ?? '');
  const status = match === null ? null : Number(match[1]);
  if (status === null || status === 429 || status >= 500) {
    return 'x:retry:' + (status === null ? 'network' : status) + ':' + slug;
  }
  return 'x:error:' + status + ':' + slug;
}

async function sendInstagramRow({ db, row, accountId, accessToken, mediaUrl, nowMs, fetchImpl }) {
  try {
    const mediaId = await publishInstagramPhoto({
      fetchImpl, igUserId: accountId, accessToken, imageUrl: mediaUrl, caption: row.caption,
    });
    const sent = await markSent({ db, id: row.id, nowMs, detail: 'instagram:media:' + mediaId });
    return sent ? 'sent' : 'skipped';
  } catch (error) {
    await markDetail({ db, id: row.id, detail: failureDetail('instagram', error, row.slug) });
    return 'failed';
  }
}

/** Keeps an in-flight TikTok publish resumable instead of uploading twice. */
async function settleTiktokPublish({ db, row, publishId, accessToken, nowMs, fetchImpl }) {
  const status = await readTiktokPublish({ fetchImpl, accessToken, publishId });
  if (status === 'PUBLISH_COMPLETE') {
    const sent = await markSent({ db, id: row.id, nowMs, detail: 'tiktok:sent:' + publishId });
    return sent ? 'sent' : 'skipped';
  }
  if (status === 'FAILED') {
    await markDetail({ db, id: row.id, detail: 'tiktok:failed:' + publishId });
    return 'failed';
  }
  await markDetail({ db, id: row.id, detail: 'tiktok:publish:' + publishId + ':' + clip(status) });
  return 'pending';
}

async function sendTiktokRow({ db, row, accessToken, mediaUrl, nowMs, fetchImpl }) {
  const inFlight = parseInFlight(row.detail);
  try {
    if (inFlight !== null) {
      return await settleTiktokPublish({ db, row, publishId: inFlight, accessToken, nowMs, fetchImpl });
    }
    const started = await startTiktokPublish({
      fetchImpl, accessToken, videoUrl: mediaUrl, caption: row.caption,
    });
    await markDetail({ db, id: row.id, detail: 'tiktok:publish:' + started.publishId + ':' + started.status });
    return 'pending';
  } catch (error) {
    await markDetail({ db, id: row.id, detail: failureDetail('tiktok', error, row.slug) });
    return 'failed';
  }
}

async function sendXRow({ db, row, accessToken, nowMs, fetchImpl }) {
  try {
    const tweetId = await publishXPost({ fetchImpl, accessToken, text: row.caption });
    const sent = await markSent({ db, id: row.id, nowMs, detail: 'x:tweet:' + tweetId });
    return sent ? 'sent' : 'skipped';
  } catch (error) {
    await markDetail({ db, id: row.id, detail: xFailureDetail(error, row.slug) });
    return 'failed';
  }
}

/** One row, one outcome: sent, failed, pending (provider still working) or skipped. */
async function sendRow({ db, network, row, accountId, accessToken, mediaUrl, nowMs, fetchImpl }) {
  if (isTerminalDetail(row.detail)) return 'skipped';
  if (network === 'instagram') {
    return sendInstagramRow({ db, row, accountId, accessToken, mediaUrl, nowMs, fetchImpl });
  }
  if (network === 'x') {
    return sendXRow({ db, row, accessToken, nowMs, fetchImpl });
  }
  return sendTiktokRow({ db, row, accessToken, mediaUrl, nowMs, fetchImpl });
}

/**
 * Posts are sent one at a time on purpose: a provider rate limit or a retry
 * must not turn into parallel writes against the same account.
 */
function sendSequentially(rows, limit, send) {
  return rows.reduce(async (previous, row) => {
    const tally = await previous;
    if (tally.sent >= limit) return tally;
    const outcome = await send(row);
    tally[outcome] += 1;
    return tally;
  }, Promise.resolve({ sent: 0, failed: 0, skipped: 0, pending: 0 }));
}

function tallyStatus(tally) {
  if (tally.sent > 0) return 'sent';
  if (tally.failed > 0) return 'failed';
  if (tally.pending > 0) return 'pending';
  return 'idle';
}

async function readPlannedRows({ db, network, day, limit }) {
  try {
    const result = await db.prepare(
      "SELECT id,slug,caption,detail FROM cms_social_queue WHERE network=? AND day=? AND status='planned' "
      + 'ORDER BY created_at LIMIT ?',
    ).bind(network, day, limit).all();
    return result?.results ?? [];
  } catch {
    return null;
  }
}

async function sentToday({ db, network, day }) {
  try {
    const row = await db.prepare("SELECT count(*) AS n FROM cms_social_queue WHERE network=? AND day=? AND status='sent'")
      .bind(network, day).first();
    return Number(row?.n ?? 0);
  } catch {
    return null;
  }
}

/**
 * Sends today's planned posts for one network. `idle` means there was nothing
 * to send, `not_configured`/`no_media` mean no external call was made.
 */
async function sendNetwork({
  db, secret, env, network, quota, nowMs, origin, fetchImpl,
}) {
  const wanted = Math.max(Number(quota?.[network]) || 0, 0);
  if (wanted === 0) return blocked(network, 'no_quota');
  const token = await readSocialToken({ db, secret, provider: network });
  if (token.status === 'missing') return blocked(network, 'not_configured');
  if (token.status !== 'ok') return blocked(network, 'unavailable');
  const mediaUrl = await mediaFor({ db, secret, env, network, origin });
  if (mediaUrl === '') return blocked(network, 'no_media');
  const day = utcDay(nowMs);
  const alreadySent = await sentToday({ db, network, day });
  if (alreadySent === null) return blocked(network, 'unavailable');
  const remaining = wanted - alreadySent;
  if (remaining <= 0) return blocked(network, 'quota_reached');
  const accessToken = await accessTokenFor({ db, secret, env, network, token, nowMs, fetchImpl });
  if (accessToken === null) return blocked(network, 'expired');
  const rows = await readPlannedRows({ db, network, day, limit: remaining * 3 });
  if (rows === null) return blocked(network, 'unavailable');
  const tally = await sendSequentially(rows, remaining, (row) => sendRow({
    db, network, row, accountId: token.accountId, accessToken, mediaUrl, nowMs, fetchImpl,
  }));
  return Object.freeze({
    network,
    status: tallyStatus(tally),
    sent: tally.sent,
    failed: tally.failed,
    skipped: tally.skipped + tally.pending,
  });
}

/**
 * Runs the task one item at a time. `reduce` keeps the call site free of a loop
 * that awaits, which reads as parallel work when it never is.
 */
function runSequentially(items, task) {
  return items.reduce(async (previous, item) => {
    const done = await previous;
    done.push(await task(item));
    return done;
  }, Promise.resolve([]));
}

/**
 * One send pass. Each network is isolated: a failure or a missing app in one
 * never stops the other. `networks` restricts the pass; the auto-publish tick
 * uses it to send X only, leaving Instagram and TikTok owner-triggered.
 */
export async function sendDay({
  db, secret, env = {}, nowMs = Date.now(), origin = '', quota, fetchImpl,
  networks = SOCIAL_NETWORKS,
}) {
  const wanted = (Array.isArray(networks) ? networks : SOCIAL_NETWORKS)
    .filter((network) => SOCIAL_NETWORKS.includes(network));
  const results = await runSequentially(wanted, async (network) => {
    try {
      return await sendNetwork({ db, secret, env, network, quota, nowMs, origin, fetchImpl });
    } catch {
      return blocked(network, 'unavailable');
    }
  });
  return Object.freeze(results);
}

/**
 * Sends today's planned X posts. The auto-publish tick calls this right after
 * planning, so a published article reaches X without a button press. Any other
 * network is untouched here: Instagram and TikTok stay owner-triggered.
 */
export async function sendXNow({
  db, secret, env = {}, nowMs = Date.now(), origin = '', fetchImpl = globalThis.fetch,
}) {
  const raw = await getSetting({ db, secret, env, key: 'M07_X_PER_DAY' });
  const perDay = Math.min(Math.max(Number(raw) || 0, 0), MAX_PER_DAY);
  const results = await sendDay({
    db, secret, env, nowMs, origin, fetchImpl,
    quota: { instagram: 0, tiktok: 0, x: perDay }, networks: ['x'],
  });
  return Object.freeze(results[0] ?? { network: 'x', status: 'idle', sent: 0, failed: 0, skipped: 0 });
}

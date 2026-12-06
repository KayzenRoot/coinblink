// CB-M07-P1-TOKEN-CUSTODY-001: encrypted social token custody.
//
// Tokens are encrypted with AES-GCM using a key derived from the owner session
// secret. Only ciphertext, IVs, the public handle and the granted scopes are
// stored. Publishing is not implemented here.
import { escapeHtml, page } from '../CB-M05/p1-production/owner-auth.mjs';

const SECRET = /^[0-9a-f]{64}$/iu;
const PROVIDERS = new Set(['x', 'instagram', 'tiktok']);

/** The vault only derives keys from a 64-hex owner secret. */
export function isVaultSecret(secret) {
  return typeof secret === 'string' && SECRET.test(secret);
}
const STATE_TTL_SECONDS = 600;
const STATE = /^[A-Za-z0-9_-]{16,128}$/u;
const IV_BYTES = 12;

function hexToBytes(value) {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function fromBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new TypeError('invalid base64url');
  const padded = value.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function vaultKey(secret, info = 'social-token-v1') {
  if (typeof secret !== 'string' || !SECRET.test(secret)) {
    throw new TypeError('vault secret must be 64 hex characters');
  }
  const material = await crypto.subtle.importKey('raw', hexToBytes(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new TextEncoder().encode('coinblink-m07-vault'),
    info: new TextEncoder().encode(info),
  }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptToken({ secret, plaintext, info }) {
  if (typeof plaintext !== 'string' || plaintext === '') throw new TypeError('plaintext is required');
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await vaultKey(secret, info);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  return Object.freeze({ ciphertext: toBase64Url(new Uint8Array(ciphertext)), iv: toBase64Url(iv) });
}

export async function decryptToken({ secret, ciphertext, iv, info }) {
  const key = await vaultKey(secret, info);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(iv) },
    key,
    fromBase64Url(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}

export async function stateDigest(state) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Bind an owner-initiated OAuth start to a one-use state digest. */
export async function createOauthState({ db, state, nowMs, ttl = STATE_TTL_SECONDS }) {
  if (typeof state !== 'string' || !STATE.test(state)) return false;
  const now = Math.floor(nowMs / 1000);
  try {
    const result = await db.prepare(
      'INSERT INTO cms_social_oauth_states(state_digest,owner_id,created_at,expires_at) VALUES (?,1,?,?)',
    ).bind(await stateDigest(state), now, now + ttl).run();
    return result?.meta?.changes === 1;
  } catch {
    return false;
  }
}

/** Atomically consume the state; a replay or expiry returns false. */
export async function consumeOauthState({ db, state, nowMs }) {
  if (typeof state !== 'string' || !STATE.test(state)) return false;
  const now = Math.floor(nowMs / 1000);
  try {
    const result = await db.prepare(
      'UPDATE cms_social_oauth_states SET consumed_at=? WHERE state_digest=? AND consumed_at IS NULL AND expires_at>?',
    ).bind(now, await stateDigest(state), now).run();
    return result?.meta?.changes === 1;
  } catch {
    return false;
  }
}

/** Seals the access token and, when present, the refresh token. */
async function sealTokenPair({ secret, token }) {
  const access = await encryptToken({ secret, plaintext: token.accessToken });
  const refresh = typeof token.refreshToken === 'string' && token.refreshToken !== ''
    ? await encryptToken({ secret, plaintext: token.refreshToken })
    : null;
  return { access, refresh };
}

export async function storeSocialAccount({ db, secret, provider, account, token, nowMs }) {
  if (!PROVIDERS.has(provider)) return { status: 'invalid' };
  if (typeof account?.id !== 'string' || account.id === ''
    || typeof account?.username !== 'string' || account.username === '') return { status: 'invalid' };
  if (typeof token?.accessToken !== 'string' || token.accessToken === '') return { status: 'invalid' };
  let access;
  let refresh;
  try {
    ({ access, refresh } = await sealTokenPair({ secret, token }));
  } catch {
    return { status: 'unavailable' };
  }
  const now = Math.floor(nowMs / 1000);
  const expiresAt = Number.isFinite(token.expiresIn) ? now + Number(token.expiresIn) : null;
  try {
    const result = await db.prepare(
      'INSERT INTO cms_social_accounts(provider,account_id,owner_id,username,display_name,scopes,'
      + 'access_token_ciphertext,access_token_iv,refresh_token_ciphertext,refresh_token_iv,expires_at,created_at,updated_at) '
      + 'VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?) '
      + 'ON CONFLICT(provider,account_id) DO UPDATE SET username=excluded.username,'
      + 'display_name=excluded.display_name,scopes=excluded.scopes,'
      + 'access_token_ciphertext=excluded.access_token_ciphertext,access_token_iv=excluded.access_token_iv,'
      + 'refresh_token_ciphertext=excluded.refresh_token_ciphertext,refresh_token_iv=excluded.refresh_token_iv,'
      + 'expires_at=excluded.expires_at,updated_at=excluded.updated_at',
    ).bind(
      provider, account.id, account.username, account.name ?? '', token.scope ?? '',
      access.ciphertext, access.iv, refresh?.ciphertext ?? null, refresh?.iv ?? null,
      expiresAt, now, now,
    ).run();
    return result?.meta?.changes === 1 ? { status: 'stored' } : { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  }
}

/**
 * Stores a token the owner pasted for a provider whose app is not connected yet
 * (Instagram, TikTok). The token is encrypted with the same vault and never
 * rendered back; the account appears in the list as "manual".
 */
export async function storeManualAccount({ db, secret, provider, username, token, nowMs = Date.now() }) {
  const allowed = ['instagram', 'tiktok'];
  if (!allowed.includes(provider)) return Object.freeze({ status: 'invalid', reason: 'provider' });
  const handle = String(username ?? '').trim().replace(/^@/u, '');
  if (!/^[A-Za-z0-9._-]{2,40}$/u.test(handle)) return Object.freeze({ status: 'invalid', reason: 'username' });
  const raw = String(token ?? '').trim();
  if (raw.length < 20 || raw.length > 4096) return Object.freeze({ status: 'invalid', reason: 'token' });
  const sealed = await encryptToken({ secret, plaintext: raw, info: 'social-token-v1' });
  const now = Math.floor(nowMs / 1000);
  await db.prepare(
    'INSERT INTO cms_social_accounts(provider,account_id,owner_id,username,display_name,scopes,'
    + 'access_token_ciphertext,access_token_iv,refresh_token_ciphertext,refresh_token_iv,expires_at,created_at,updated_at) '
    + "VALUES (?,?,1,?,?,?,?,?,NULL,NULL,NULL,?,?) "
    + 'ON CONFLICT(provider,account_id) DO UPDATE SET username=excluded.username,'
    + 'access_token_ciphertext=excluded.access_token_ciphertext,access_token_iv=excluded.access_token_iv,'
    + 'updated_at=excluded.updated_at',
  ).bind(provider, 'manual:' + handle, handle, handle, 'manual', sealed.ciphertext, sealed.iv, now, now).run();
  return Object.freeze({ status: 'stored', provider, username: handle });
}

export async function listSocialAccounts(db) {
  const result = await db.prepare(
    'SELECT provider,account_id AS accountId,username,display_name AS displayName,scopes,'
    + 'expires_at AS expiresAt,updated_at AS updatedAt FROM cms_social_accounts WHERE owner_id=1 ORDER BY provider',
  ).all();
  return result?.results ?? [];
}

export async function revokeSocialAccount({ db, provider, accountId }) {
  if (!PROVIDERS.has(provider) || typeof accountId !== 'string' || accountId === '') return { status: 'invalid' };
  const result = await db.prepare('DELETE FROM cms_social_accounts WHERE provider=? AND account_id=? AND owner_id=1')
    .bind(provider, accountId).run();
  return result?.meta?.changes === 1 ? { status: 'revoked' } : { status: 'missing' };
}

/**
 * Replaces the ciphertexts of an already connected account after a refresh. It
 * never touches the public profile, so a refresh cannot rename the row.
 */
export async function updateSocialToken({ db, secret, provider, accountId, token, nowMs = Date.now() }) {
  if (!PROVIDERS.has(provider) || typeof accountId !== 'string' || accountId === '') return { status: 'invalid' };
  if (typeof token?.accessToken !== 'string' || token.accessToken === '') return { status: 'invalid' };
  let access;
  let refresh;
  try {
    ({ access, refresh } = await sealTokenPair({ secret, token }));
  } catch {
    return { status: 'unavailable' };
  }
  const now = Math.floor(nowMs / 1000);
  const expiresAt = Number.isFinite(token.expiresIn) ? now + Number(token.expiresIn) : null;
  try {
    const result = await db.prepare(
      'UPDATE cms_social_accounts SET access_token_ciphertext=?,access_token_iv=?,'
      + 'refresh_token_ciphertext=COALESCE(?,refresh_token_ciphertext),'
      + 'refresh_token_iv=COALESCE(?,refresh_token_iv),expires_at=?,updated_at=? '
      + 'WHERE provider=? AND account_id=? AND owner_id=1',
    ).bind(
      access.ciphertext, access.iv, refresh?.ciphertext ?? null, refresh?.iv ?? null,
      expiresAt, now, provider, accountId,
    ).run();
    return result?.meta?.changes === 1 ? { status: 'updated' } : { status: 'missing' };
  } catch {
    return { status: 'unavailable' };
  }
}

/**
 * Decrypts the stored token for a provider. The publisher is the only caller:
 * the plaintext lives inside one request and is never returned to a page.
 */
export async function readSocialToken({ db, secret, provider }) {
  if (!PROVIDERS.has(provider)) return Object.freeze({ status: 'invalid' });
  let row;
  try {
    row = await db.prepare(
      'SELECT account_id AS accountId,username,access_token_ciphertext AS accessCiphertext,'
      + 'access_token_iv AS accessIv,refresh_token_ciphertext AS refreshCiphertext,'
      + 'access_token_iv AS accessIv,refresh_token_ciphertext AS refreshCiphertext,'
      + 'refresh_token_iv AS refreshIv,expires_at AS expiresAt FROM cms_social_accounts '
      + "WHERE provider=? AND owner_id=1 AND account_id NOT LIKE 'manual:%' ORDER BY updated_at DESC LIMIT 1",
    ).bind(provider).first();
  } catch {
    return Object.freeze({ status: 'unavailable' });
  }
  if (row === null || row === undefined) return Object.freeze({ status: 'missing' });
  try {
    const accessToken = await decryptToken({
      secret, ciphertext: row.accessCiphertext, iv: row.accessIv,
    });
    const refreshToken = typeof row.refreshCiphertext === 'string' && typeof row.refreshIv === 'string'
      ? await decryptToken({ secret, ciphertext: row.refreshCiphertext, iv: row.refreshIv })
      : null;
    return Object.freeze({
      status: 'ok',
      accountId: String(row.accountId ?? ''),
      username: String(row.username ?? ''),
      accessToken,
      refreshToken,
      expiresAt: row.expiresAt === null || row.expiresAt === undefined ? null : Number(row.expiresAt),
    });
  } catch {
    return Object.freeze({ status: 'unavailable' });
  }
}

function csrfField(csrf) {
  return '<input type="hidden" name="csrf" value="' + escapeHtml(csrf) + '">';
}

export function socialPage({ accounts, csrf, message = '', quota = null, plan = [] }) {
  const items = accounts.map((account) => '<li><strong>@' + escapeHtml(account.username) + '</strong>'
    + ' <span class="admin__note">· ' + escapeHtml(account.provider) + ' · '
    + escapeHtml(account.scopes || 'no scopes reported') + '</span>'
    + '<form method="post" action="/admin/social/revoke">' + csrfField(csrf)
    + '<input type="hidden" name="provider" value="' + escapeHtml(account.provider) + '">'
    + '<input type="hidden" name="accountId" value="' + escapeHtml(account.accountId) + '">'
    + '<button type="submit">Disconnect</button></form></li>').join('');
  return page('Social accounts', '<p><a href="/admin">Owner workspace</a> · <a href="/admin/drafts">Drafts</a>'
    + ' · <a href="/admin/research">Research desk</a> · <a href="/admin/security">Security and audit</a></p>'
    + (accounts.length === 0 ? '<p>No social account is connected.</p>'
      : '<ul class="admin__drafts">' + items + '</ul>')
    + '<p><a class="admin__button" href="/api/oauth/x/start">Connect X</a>'
    + ' <a class="admin__button" href="/api/oauth/instagram/start">Connect Instagram</a>'
    + ' <a class="admin__button" href="/api/oauth/tiktok/start">Connect TikTok</a></p>'
    + (message === '' ? '' : '<p class="admin__error" role="alert">' + escapeHtml(message) + '</p>')
    + '<h2>Manual token</h2>'
    + '<p class="admin__note">For Instagram and TikTok while their developer apps are not connected. '
    + 'The token is encrypted with the same vault and never rendered back.</p>'
    + '<form method="post" action="/admin/social/manual" class="admin__draft-form">' + csrfField(csrf)
    + '<label>Provider<select name="provider"><option value="instagram">Instagram</option>'
    + '<option value="tiktok">TikTok</option></select></label>'
    + '<label>Handle<input name="username" required maxlength="40" placeholder="coinblink"></label>'
    + '<label>Access token<input name="token" type="password" required autocomplete="off"></label>'
    + '<button type="submit">Store token</button></form>'
    + '<p class="admin__note">Tokens are encrypted with AES-GCM at rest. Connecting an account stores '
    + 'the token only; Instagram and TikTok posts wait until you send the reviewed plan, '
    + 'and X posts send automatically when planned.</p>'
    + (quota === null ? '' : '<h2>Daily plan</h2>'
      + '<p class="admin__note">Instagram ' + Number(quota.instagram) + '/day · TikTok ' + Number(quota.tiktok) + '/day. '
      + 'Set the quotas in Settings, group Social.</p>'
      + '<p class="admin__note">X posts send automatically when planned, up to the daily quota in Settings.</p>'
      + '<form method="post" action="/admin/social/plan" class="admin__draft-form">' + csrfField(csrf)
      + '<input type="hidden" name="mode" value="dry">'
      + '<button type="submit">Preview today plan</button></form>'
      + '<form method="post" action="/admin/social/plan" class="admin__draft-form">' + csrfField(csrf)
      + '<input type="hidden" name="mode" value="plan">'
      + '<button type="submit">Plan today</button></form>'
      + '<form method="post" action="/admin/social/send" class="admin__draft-form">' + csrfField(csrf)
      + '<button type="submit">Send today plan</button></form>'
      + (plan.length === 0 ? '<p>Nothing planned yet today.</p>'
        : '<ul class="admin__drafts">' + plan.map((row) => '<li><strong>' + escapeHtml(row.network)
          + '</strong> <span class="admin__note">· ' + escapeHtml(row.slug) + ' · ' + escapeHtml(row.status)
          + (row.detail === undefined || row.detail === '' ? '' : ' · ' + escapeHtml(row.detail))
          + '</span><pre>' + escapeHtml(row.caption) + '</pre>'
          + '<form method="post" action="/admin/social/queue/dismiss">' + csrfField(csrf)
          + '<input type="hidden" name="network" value="' + escapeHtml(row.network) + '">'
          + '<input type="hidden" name="slug" value="' + escapeHtml(row.slug) + '">'
          + '<button type="submit">Remove from plan</button></form></li>').join('') + '</ul>'))
    + '<form method="post" action="/admin/logout">' + csrfField(csrf) + '<button type="submit">Sign out</button></form>');
}

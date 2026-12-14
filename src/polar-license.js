'use strict';
// Polar.sh license check for AttachmentGuard Pro: one POST when the user clicks Activate or
// Re-verify (or once on load when the offline grace is nearly used up), then a 30-day offline
// grace cache sealed with HMAC-SHA-256 so edits to the stored record are detected.

const { sha256Hex, hmacSha256Hex, safeEqual } = require('./core/sha256');

const POLAR_VALIDATE_URL = 'https://api.polar.sh/v1/customer-portal/license-keys/validate';
const POLAR_ORG_ID = 'REPLACE_WITH_POLAR_ORG_ID';
const POLAR_CHECKOUT_URL = 'REPLACE_WITH_POLAR_CHECKOUT_URL';
const OFFLINE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const AUTO_REVERIFY_WINDOW_MS = 5 * 24 * 60 * 60 * 1000;
const MAX_BACKWARDS_SKEW_MS = 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_KEY_RE = /^[\x21-\x7E]{6,200}$/;
const FREE_FEATURES = Object.freeze(['scan-vault', 'audit-results', 'copy-summary', 'restore-quarantine']);
const PRO_FEATURES = Object.freeze(['quarantine-orphans', 'dedupe-duplicates', 'relink-broken-embeds', 'export-report']);

function isPlaceholderOrgId(id) {
  return typeof id !== 'string' || !id.trim() || id.includes('REPLACE_WITH') || !UUID_RE.test(id.trim());
}
function isPlaceholderCheckoutUrl(url) {
  return typeof url !== 'string' || url.includes('REPLACE_WITH') || !/^https:\/\/[^\s/]+\.[^\s/]+/i.test(url);
}
function redactLicenseKey(raw) {
  const k = String(raw || '').trim();
  return k.length <= 8 ? '****' : `${k.slice(0, 4)}...${k.slice(-4)}`;
}
function parseExpiresAt(raw) {
  if (raw === null || raw === undefined || raw === '') return { ok: true, ms: null };
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) ? { ok: true, ms } : { ok: false, ms: NaN };
}

function cacheBody(r) {
  return JSON.stringify({
    version: r.version, keyHash: r.keyHash, organizationId: r.organizationId, licenseId: r.licenseId || null,
    status: r.status, tier: r.tier, validatedAt: r.validatedAt, graceUntil: r.graceUntil, expiresAt: r.expiresAt,
  });
}
// The seal is keyed with the license key and organisation, so it is tamper-evident, not tamper-proof.
function computeCacheIntegrity(record, licenseKey) {
  return hmacSha256Hex(`attachmentguard-cache-v1|${record.organizationId}|${String(licenseKey || '').trim()}`, cacheBody(record));
}
function verifyCacheIntegrity(record, licenseKey) {
  if (!record || typeof record !== 'object' || typeof record.integrity !== 'string') return false;
  return safeEqual(record.integrity, computeCacheIntegrity(record, licenseKey));
}

function isLicenseActive(st, now = Date.now()) {
  if (!st || st.valid !== true || st.tier !== 'pro' || (st.status !== 'granted' && st.status !== 'offline_grace')) {
    return { active: false, reason: 'This feature needs an AttachmentGuard Pro license key.' };
  }
  if (st.expiresAt !== null && st.expiresAt !== undefined && (!Number.isFinite(st.expiresAt) || now >= st.expiresAt)) {
    return { active: false, reason: 'Your AttachmentGuard Pro license has expired.' };
  }
  if (typeof st.validatedAt === 'number' && now < st.validatedAt - MAX_BACKWARDS_SKEW_MS) {
    return { active: false, reason: 'System clock skew detected. Re-verify your license key.' };
  }
  if (typeof st.graceUntil === 'number' && now > st.graceUntil) {
    return { active: false, reason: 'The 30-day offline grace period ended. Connect to the internet and re-verify.' };
  }
  return { active: true, reason: '' };
}

function checkFeatureAccess(feature, licenseState, now = Date.now()) {
  const active = isLicenseActive(licenseState, now);
  if (FREE_FEATURES.includes(feature)) {
    return { allowed: true, tier: active.active ? 'pro' : 'free', isProFeature: false, reason: 'Included in the free core.' };
  }
  if (!PRO_FEATURES.includes(feature)) return { allowed: false, tier: 'free', isProFeature: false, reason: 'Unknown feature.' };
  if (active.active) {
    return { allowed: true, tier: 'pro', isProFeature: true, reason: licenseState.status === 'offline_grace' ? 'Unlocked from the 30-day offline cache.' : 'Unlocked by your Polar.sh license.' };
  }
  return { allowed: false, tier: 'free', isProFeature: true, reason: active.reason };
}

// True when the cached grace has under five days left (or has lapsed) and a quiet re-check is due.
function needsReverify(state, now = Date.now()) {
  if (!state) return false;
  if (state.status === 'grace_expired') return true;
  return state.valid === true && state.status === 'offline_grace' && typeof state.graceUntil === 'number' && state.graceUntil - now < AUTO_REVERIFY_WINDOW_MS;
}

function fail(status, message, extra = {}) {
  return { valid: false, tier: 'free', status, offline: false, message, ...extra };
}

class PolarLicenseManager {
  constructor(opts = {}) {
    this.requestUrl = typeof opts.requestUrl === 'function' ? opts.requestUrl : null;
    this.organizationId = typeof opts.organizationId === 'string' ? opts.organizationId.trim() : POLAR_ORG_ID;
    this.validateUrl = opts.validateUrl || POLAR_VALIDATE_URL;
    this.checkoutUrl = opts.checkoutUrl || POLAR_CHECKOUT_URL;
    this.gracePeriodMs = typeof opts.gracePeriodMs === 'number' ? opts.gracePeriodMs : OFFLINE_GRACE_MS;
    this.nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    this._memoryCache = null;
    this._loadCacheFn = typeof opts.loadCache === 'function' ? opts.loadCache : null;
    this._saveCacheFn = typeof opts.saveCache === 'function' ? opts.saveCache : null;
  }

  _readCache(key) {
    const raw = this._loadCacheFn ? this._loadCacheFn() : this._memoryCache;
    if (!raw || typeof raw !== 'object' || raw.organizationId !== this.organizationId) return null;
    return verifyCacheIntegrity(raw, key) ? raw : null;
  }

  async _writeCache(record, key) {
    const sealed = { ...record, integrity: computeCacheIntegrity(record, key) };
    this._memoryCache = sealed;
    if (this._saveCacheFn) await this._saveCacheFn(sealed);
    return sealed;
  }

  async clearLicense() {
    this._memoryCache = null;
    if (this._saveCacheFn) await this._saveCacheFn(null);
    return fail('unlicensed', 'Pro license cleared. AttachmentGuard is running in free mode.');
  }

  // `licenseKey` is the key the user activated (from saved settings), never the live text box.
  getCachedState(licenseKey) {
    const key = typeof licenseKey === 'string' ? licenseKey.trim() : '';
    if (!key) return fail('unlicensed', 'Running in free mode.');
    const record = this._readCache(key);
    if (!record) return fail('unlicensed', 'Running in free mode.');
    if (sha256Hex(key) !== record.keyHash) return fail('key_mismatch', 'The saved key does not match the cached license.');
    if (record.status !== 'granted') return fail(record.status || 'revoked', 'The cached license is not granted.');
    const now = this.nowFn();
    if (record.expiresAt !== null && record.expiresAt !== undefined && (!Number.isFinite(record.expiresAt) || now >= record.expiresAt)) {
      return fail('expired', 'The Pro license has expired.', { offline: true });
    }
    if (typeof record.validatedAt !== 'number' || now < record.validatedAt - MAX_BACKWARDS_SKEW_MS) {
      return fail('clock_skew', 'System clock skew detected. Reconnect to re-verify.', { offline: true });
    }
    if (typeof record.graceUntil !== 'number' || now > record.graceUntil) {
      return fail('grace_expired', 'The 30-day offline grace period ended. Reconnect to re-verify.', { offline: true });
    }
    return {
      valid: true, tier: 'pro', status: 'offline_grace', offline: true, licenseId: record.licenseId || null, redactedKey: record.redactedKey,
      validatedAt: record.validatedAt, graceUntil: record.graceUntil, expiresAt: record.expiresAt, message: 'Pro is active from the 30-day offline cache.',
    };
  }

  _fallback(key, extra) {
    const cached = this.getCachedState(key);
    if (cached.valid || ['grace_expired', 'expired', 'clock_skew'].includes(cached.status)) return { ...cached, ...extra };
    return null;
  }

  async validateLicenseKey(rawKey) {
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!key || !VALID_KEY_RE.test(key)) return fail('invalid', 'The license key format is not valid.');
    if (isPlaceholderOrgId(this.organizationId)) return fail('misconfigured', 'The Polar organization ID is not set yet. See POLAR-SETUP.md.');
    if (!this.requestUrl) return fail('misconfigured', 'The network adapter is unavailable.');

    let response;
    try {
      response = await this.requestUrl({
        url: this.validateUrl, method: 'POST', contentType: 'application/json',
        body: JSON.stringify({ key, organization_id: this.organizationId }), throw: false,
      });
    } catch (err) {
      const cached = this._fallback(key, { networkError: err && err.message ? err.message : 'Network error' });
      return cached || fail('network_error', 'Could not reach Polar.sh to check the license key.', { offline: true });
    }

    const code = response && typeof response.status === 'number' ? response.status : 0;
    let json = null;
    if (response) {
      try { const parsed = response.json; if (parsed && typeof parsed === 'object') json = parsed; } catch { json = null; }
      if (!json && typeof response.text === 'string' && response.text.trim()) {
        try { const parsed = JSON.parse(response.text); if (parsed && typeof parsed === 'object') json = parsed; } catch { json = null; }
      }
    }

    if (code === 404 || code === 400 || code === 403 || code === 422) {
      await this.clearLicense();
      const detail = json && typeof json.detail === 'string' ? json.detail : code === 404 ? 'License key not found.' : 'License key invalid or revoked.';
      return fail(code === 404 ? 'not_found' : 'revoked', detail, { httpStatus: code });
    }
    if (code === 429 || code >= 500) {
      const cached = this._fallback(key, { httpStatus: code });
      return cached || fail('server_error', `Polar.sh is temporarily unavailable (HTTP ${code}).`, { offline: true, httpStatus: code });
    }
    if (code !== 200 || !json) {
      return fail('error', `Unexpected Polar.sh response (HTTP ${code}). Your saved license was left unchanged.`, { httpStatus: code });
    }

    const apiStatus = String(json.status || '').toLowerCase();
    if (apiStatus !== 'granted' || json.disabled === true) {
      await this.clearLicense();
      return fail(apiStatus || 'revoked', `The license key status is "${apiStatus || 'disabled'}".`);
    }
    const now = this.nowFn();
    const exp = parseExpiresAt(json.expires_at);
    if (!exp.ok) { await this.clearLicense(); return fail('invalid_expiry', 'The license expiry time could not be read.'); }
    if (exp.ms !== null && now >= exp.ms) { await this.clearLicense(); return fail('expired', 'The license key has expired.'); }

    const record = {
      version: 1, keyHash: sha256Hex(key), redactedKey: redactLicenseKey(key), organizationId: this.organizationId,
      licenseId: json.id || null, status: 'granted', tier: 'pro', validatedAt: now, graceUntil: now + this.gracePeriodMs, expiresAt: exp.ms,
    };
    await this._writeCache(record, key);
    return {
      valid: true, tier: 'pro', status: 'granted', offline: false, licenseId: record.licenseId, redactedKey: record.redactedKey,
      validatedAt: record.validatedAt, graceUntil: record.graceUntil, expiresAt: record.expiresAt, message: 'AttachmentGuard Pro is active.',
    };
  }
}

module.exports = {
  POLAR_VALIDATE_URL, POLAR_ORG_ID, POLAR_CHECKOUT_URL, OFFLINE_GRACE_MS, AUTO_REVERIFY_WINDOW_MS, MAX_BACKWARDS_SKEW_MS,
  FREE_FEATURES, PRO_FEATURES, isPlaceholderOrgId, isPlaceholderCheckoutUrl, redactLicenseKey, computeCacheIntegrity,
  verifyCacheIntegrity, isLicenseActive, checkFeatureAccess, needsReverify, PolarLicenseManager,
};

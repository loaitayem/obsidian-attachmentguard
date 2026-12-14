import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './helpers.mjs';

const pl = loadModule('polar-license.js');
const ORG = '123e4567-e89b-42d3-a456-426614174000';
const KEY = 'AGPRO-ABCD-1234-EFGH';
const DAY = 86400000;

function setup({ responses = [], now = { t: 1_800_000_000_000 }, org = ORG } = {}) {
  const calls = [];
  let cache = null;
  const queue = [...responses];
  const mgr = new pl.PolarLicenseManager({
    organizationId: org, nowFn: () => now.t,
    requestUrl: async (req) => { calls.push(req); const next = queue.shift(); if (next instanceof Error) throw next; return next; },
    loadCache: () => cache, saveCache: async (c) => { cache = c; },
  });
  return { mgr, calls, now, getCache: () => cache, setCache: (c) => { cache = c; } };
}
const granted = (extra = {}) => ({ status: 200, json: { id: 'lic_1', status: 'granted', ...extra } });

test('placeholder or malformed organization ids fail closed with zero network calls', async () => {
  for (const org of [pl.POLAR_ORG_ID, '', 'not-a-uuid', 'REPLACE_WITH_POLAR_ORG_ID']) {
    const { mgr, calls } = setup({ org });
    const r = await mgr.validateLicenseKey(KEY);
    assert.equal(r.status, 'misconfigured');
    assert.equal(calls.length, 0);
  }
  assert.equal(pl.isPlaceholderCheckoutUrl(pl.POLAR_CHECKOUT_URL), true);
  assert.equal(pl.isPlaceholderCheckoutUrl('https://buy.polar.sh/polar_cl_abc'), false);
  assert.equal(pl.isPlaceholderCheckoutUrl('http://insecure.example/x'), true);
});

test('malformed keys never reach the network', async () => {
  const { mgr, calls } = setup();
  for (const bad of ['', '   ', 'short', 'has space inside key', 'x'.repeat(201), 42]) assert.equal((await mgr.validateLicenseKey(bad)).status, 'invalid');
  assert.equal(calls.length, 0);
});

test('activation posts exactly the documented request to the Polar validate endpoint', async () => {
  const { mgr, calls } = setup({ responses: [granted()] });
  const r = await mgr.validateLicenseKey(`  ${KEY}  `);
  assert.equal(r.valid, true);
  assert.equal(r.status, 'granted');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.polar.sh/v1/customer-portal/license-keys/validate');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].throw, false);
  assert.deepEqual(JSON.parse(calls[0].body), { key: KEY, organization_id: ORG });
  assert.equal(Object.keys(calls[0]).some((k) => /auth|header/i.test(k)), false);
  assert.equal(r.redactedKey, 'AGPR...EFGH');
});

test('a granted license works offline for exactly 30 days', async () => {
  const ctx = setup({ responses: [granted()] });
  const t0 = ctx.now.t;
  await ctx.mgr.validateLicenseKey(KEY);
  ctx.now.t = t0 + 30 * DAY;
  assert.equal(ctx.mgr.getCachedState(KEY).status, 'offline_grace');
  ctx.now.t = t0 + 30 * DAY + 1;
  assert.equal(ctx.mgr.getCachedState(KEY).status, 'grace_expired');
});

test('cache is HMAC-sealed: edits, wrong key and wrong organization are rejected', async () => {
  const ctx = setup({ responses: [granted()] });
  await ctx.mgr.validateLicenseKey(KEY);
  const good = ctx.getCache();
  assert.match(good.integrity, /^[0-9a-f]{64}$/);
  assert.equal(ctx.mgr.getCachedState(KEY).valid, true);
  assert.equal(ctx.mgr.getCachedState('AGPRO-OTHER-KEY-0000').valid, false);
  ctx.setCache({ ...good, graceUntil: good.graceUntil + 365 * DAY });
  assert.equal(ctx.mgr.getCachedState(KEY).status, 'unlicensed');
  ctx.setCache({ ...good, tier: 'enterprise' });
  assert.equal(ctx.mgr.getCachedState(KEY).valid, false);
  ctx.setCache({ ...good, organizationId: 'other' });
  assert.equal(ctx.mgr.getCachedState(KEY).valid, false);
  ctx.setCache({ ...good, integrity: 'a'.repeat(64) });
  assert.equal(ctx.mgr.getCachedState(KEY).valid, false);
  assert.equal(ctx.mgr.getCachedState('').status, 'unlicensed');
});

test('revoked, disabled, unknown and expired keys clear the cache', async () => {
  for (const res of [{ status: 404, json: { detail: 'Not found' } }, { status: 422, text: '{}' }, { status: 200, json: { status: 'revoked' } }, { status: 200, json: { status: 'granted', disabled: true } }, { status: 200, json: { status: 'granted', expires_at: '2000-01-01T00:00:00Z' } }, { status: 200, json: { status: 'granted', expires_at: 'garbage' } }]) {
    const ctx = setup({ responses: [granted(), res] });
    await ctx.mgr.validateLicenseKey(KEY);
    assert.notEqual(ctx.getCache(), null);
    const r = await ctx.mgr.validateLicenseKey(KEY);
    assert.equal(r.valid, false, JSON.stringify(res));
    assert.equal(ctx.getCache(), null, JSON.stringify(res));
  }
});

test('captive portal page (200, non-JSON) is rejected and leaves the cache alone', async () => {
  const ctx = setup({ responses: [granted(), { status: 200, text: '<html>Sign in to Wi-Fi</html>', get json() { throw new SyntaxError('bad json'); } }] });
  await ctx.mgr.validateLicenseKey(KEY);
  const r = await ctx.mgr.validateLicenseKey(KEY);
  assert.equal(r.status, 'error');
  assert.equal(r.valid, false);
  assert.notEqual(ctx.getCache(), null);
  assert.equal(ctx.mgr.getCachedState(KEY).valid, true);
});

test('network failure, rate limits and server errors use the cached grace', async () => {
  for (const res of [new Error('offline'), { status: 503, text: 'down' }, { status: 429, text: 'slow' }]) {
    const ctx = setup({ responses: [granted(), res] });
    await ctx.mgr.validateLicenseKey(KEY);
    ctx.now.t += 3 * DAY;
    const r = await ctx.mgr.validateLicenseKey(KEY);
    assert.equal(r.valid, true);
    assert.equal(r.status, 'offline_grace');
  }
  const cold = setup({ responses: [new Error('offline')] });
  assert.equal((await cold.mgr.validateLicenseKey(KEY)).status, 'network_error');
  const cold2 = setup({ responses: [{ status: 500, text: '' }] });
  assert.equal((await cold2.mgr.validateLicenseKey(KEY)).status, 'server_error');
});

test('clock rolled far backwards invalidates the cached license', async () => {
  const ctx = setup({ responses: [granted()] });
  await ctx.mgr.validateLicenseKey(KEY);
  ctx.now.t -= 2 * DAY;
  assert.equal(ctx.mgr.getCachedState(KEY).status, 'clock_skew');
  ctx.now.t += 2 * DAY - 3600000;
  assert.equal(ctx.mgr.getCachedState(KEY).valid, true);
});

test('free features are always allowed; pro features need an active license', async () => {
  const none = pl.checkFeatureAccess('quarantine-orphans', { valid: false });
  assert.equal(none.allowed, false);
  assert.equal(none.tier, 'free');
  for (const f of pl.FREE_FEATURES) assert.equal(pl.checkFeatureAccess(f, null).allowed, true, f);
  const ctx = setup({ responses: [granted()] });
  const st = await ctx.mgr.validateLicenseKey(KEY);
  for (const f of pl.PRO_FEATURES) assert.equal(pl.checkFeatureAccess(f, st, ctx.now.t).allowed, true, f);
  assert.equal(pl.checkFeatureAccess('made-up', st, ctx.now.t).allowed, false);
  assert.equal(pl.checkFeatureAccess('export-report', st, ctx.now.t + 31 * DAY).allowed, false);
  assert.equal(pl.checkFeatureAccess('export-report', { ...st, tier: 'free' }, ctx.now.t).allowed, false);
});

test('a quiet re-verify is due only in the last five days of grace or after', async () => {
  const ctx = setup({ responses: [granted()] });
  await ctx.mgr.validateLicenseKey(KEY);
  const t0 = ctx.now.t;
  assert.equal(pl.needsReverify(ctx.mgr.getCachedState(KEY), t0), false);
  ctx.now.t = t0 + 24 * DAY;
  assert.equal(pl.needsReverify(ctx.mgr.getCachedState(KEY), ctx.now.t), false);
  ctx.now.t = t0 + 26 * DAY;
  assert.equal(pl.needsReverify(ctx.mgr.getCachedState(KEY), ctx.now.t), true);
  ctx.now.t = t0 + 31 * DAY;
  assert.equal(pl.needsReverify(ctx.mgr.getCachedState(KEY), ctx.now.t), true);
  assert.equal(pl.needsReverify(null), false);
  assert.equal(pl.needsReverify({ status: 'unlicensed', valid: false }), false);
});

test('clearing a license removes the cache, back to free mode', async () => {
  const ctx = setup({ responses: [granted()] });
  await ctx.mgr.validateLicenseKey(KEY);
  const r = await ctx.mgr.clearLicense();
  assert.equal(r.status, 'unlicensed');
  assert.equal(ctx.getCache(), null);
  assert.equal(ctx.mgr.getCachedState(KEY).valid, false);
});

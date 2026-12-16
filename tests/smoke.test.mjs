import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';

// This suite writes data: require a specifically named, isolated local database.
const database = new URL(process.env.DATABASE_URL || 'http://missing.invalid');
if (!['localhost', '127.0.0.1', '[::1]', 'postgres', 'db'].includes(database.hostname) || !/^\/academicall_(test|smoke|ci)(?:_|$)/.test(database.pathname)) {
  throw new Error('Smoke tests require a disposable local academicall_test/smoke/ci database.');
}
Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'smoke-only-long-jwt-secret', VAULT_ENCRYPTION_KEY: '00'.repeat(32), PAYSTACK_SECRET_KEY: 'smoke-only-paystack-key', AUTO_SEED_INSTITUTIONS: 'false', VAULT_MAX_FILE_MB: '0.001', VAULT_QUOTA_MB: '0.0015' });
delete process.env.FIREBASE_SERVICE_ACCOUNT;
const require = createRequire(import.meta.url);
const { prisma } = require('../dist/lib/prisma');
const { saveFeatureState, getFeatureState } = require('../dist/lib/features');
const { saveBilling, DEFAULT_BILLING } = require('../dist/lib/billing');
const { revokeSessions } = require('../dist/lib/security');
const { closeRealtime } = require('../dist/lib/realtime');
const jwt = require('jsonwebtoken'), bcrypt = require('bcryptjs');
const app = require('../dist/app').default;
const runId = randomUUID();
const users = [];
let server, base, settings, counter = 0;
const originalFetch = globalThis.fetch;
const features = () => ({ off: {}, limited: {}, maintenance: { on: false }, banner: { on: false } });
async function user(overrides = {}) {
  const u = await prisma.user.create({ data: { email: `${runId}-${users.length}@smoke.academicall`, name: 'Smoke user', role: 'user', status: 'active', ...overrides } });
  users.push(u.id);
  return { ...u, token: jwt.sign({ sub: u.id, email: u.email, role: u.role }, process.env.JWT_SECRET) };
}
async function request(path, { token, method = 'GET', body, headers = {} } = {}) {
  const response = await originalFetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `198.51.100.${1 + Math.floor(counter++ / 60)}`, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const raw = await response.text();
  let data; try { data = JSON.parse(raw); } catch { data = raw; }
  return { status: response.status, data, headers: response.headers };
}
before(async () => {
  await prisma.$queryRaw`SELECT 1`;
  settings = await prisma.setting.findMany({ where: { key: { in: ['features', 'billing'] } } });
  await saveFeatureState(features()); await saveBilling(DEFAULT_BILLING);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(async () => {
  globalThis.fetch = originalFetch;
  if (settings) {
    for (const key of ['features', 'billing']) {
      const old = settings.find(s => s.key === key);
      if (old) await prisma.setting.upsert({ where: { key }, create: { key, value: old.value }, update: { value: old.value } });
      else await prisma.setting.deleteMany({ where: { key } });
    }
  }
  await prisma.payment.deleteMany({ where: { userId: { in: users } } });
  await prisma.subscription.deleteMany({ where: { userId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
  closeRealtime();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await prisma.$disconnect();
});

test('production refuses every missing required variable and development secrets', () => {
  const good = { ...process.env, NODE_ENV: 'production' };
  for (const name of ['DATABASE_URL', 'JWT_SECRET', 'VAULT_ENCRYPTION_KEY', 'PAYSTACK_SECRET_KEY']) {
    const env = { ...good }; delete env[name];
    const result = spawnSync(process.execPath, ['dist/server.js'], { env, encoding: 'utf8', timeout: 5000 });
    assert.notEqual(result.status, 0); assert.match(result.stderr, new RegExp(name));
    assert.ok(!result.stderr.includes(good.VAULT_ENCRYPTION_KEY));
    assert.ok(!result.stderr.includes(good.DATABASE_URL));
  }
  for (const secret of ['dev-secret', 'dev-secret-not-for-production', 'short']) {
    const result = spawnSync(process.execPath, ['dist/server.js'], { env: { ...good, JWT_SECRET: secret }, encoding: 'utf8', timeout: 5000 });
    assert.notEqual(result.status, 0); assert.match(result.stderr, /JWT_SECRET/);
  }
});
test('health returns names only and works against PostgreSQL', async () => {
  const old = process.env.PAYSTACK_SECRET_KEY; delete process.env.PAYSTACK_SECRET_KEY;
  try {
    const r = await request('/health'); assert.equal(r.status, 200); assert.equal(r.data.db, 'ok');
    assert.deepEqual(r.data.missingEnv, ['PAYSTACK_SECRET_KEY']);
    assert.ok(!JSON.stringify(r.data).includes(process.env.JWT_SECRET));
    assert.ok(!JSON.stringify(r.data).includes(process.env.DATABASE_URL));
  } finally { process.env.PAYSTACK_SECRET_KEY = old; }
});
test('auth, forced password change, role/status invalidation and session revocation', async () => {
  const u = await user({ mustChangePassword: true, passwordHash: await bcrypt.hash('old-test-password', 4) });
  const login = await request('/auth/login', { method: 'POST', body: { identifier: u.email, password: 'old-test-password' } });
  assert.equal(login.status, 200); const token = login.data.token; assert.ok(token);
  assert.equal((await request('/courses', { token })).data.code, 'password_change_required');
  assert.equal((await request('/auth/me', { token })).status, 200);
  assert.equal((await request('/auth/password/change', { token, method: 'POST', body: { currentPassword: 'old-test-password', newPassword: 'new-test-password' } })).status, 200);
  assert.equal((await request('/courses', { token })).status, 200);
  assert.equal((await request('/admin/security', { token })).status, 403);
  await prisma.user.update({ where: { id: u.id }, data: { role: 'admin' } });
  assert.equal((await request('/admin/security', { token })).status, 200);
  await prisma.user.update({ where: { id: u.id }, data: { status: 'suspended' } });
  assert.equal((await request('/auth/me', { token })).status, 401);
  await prisma.user.update({ where: { id: u.id }, data: { status: 'active' } });
  await revokeSessions(u.id);
  assert.equal((await request('/auth/me', { token })).data.code, 'session_revoked');
});
test('auth snapshots cache reads and invalidate around in-flight writes', async () => {
  const cache = require('../dist/lib/authCache');
  const clock = Date.now; let reads = 0;
  try {
    const future = clock() + 60000; Date.now = () => future;
    const load = async () => ({ id: 'cache-smoke-only', status: 'active', reads: ++reads });
    await cache.cachedAuthUser('cache-smoke-only', load);
    await cache.cachedAuthUser('cache-smoke-only', load);
    assert.equal(reads, 1);
    cache.beginAuthWrite(); cache.endAuthWrite();
    await cache.cachedAuthUser('cache-smoke-only', load);
    assert.equal(reads, 2);
  } finally { Date.now = clock; }
});
test('off/limited flags give 403 JSON, upgrade remains clean, staff bypass works', async () => {
  const u = await user(), admin = await user({ role: 'admin' });
  const state = features(); state.off.search = { at: new Date().toISOString() };
  await saveFeatureState(state);
  let r = await request('/search?q=math', { token: u.token });
  assert.equal(r.status, 403); assert.equal(r.data.code, 'feature_off'); assert.ok(r.data.upgrade.path);
  assert.equal((await request('/search?q=math', { token: admin.token })).status, 200);
  state.off = {}; state.limited.search = { at: new Date().toISOString(), audience: { roles: ['aspirant'] } };
  await saveFeatureState(state);
  assert.equal((await request('/search?q=math', { token: u.token })).status, 403);
  state.limited = {}; state.off.upgrade = { at: new Date().toISOString() };
  await saveFeatureState(state);
  assert.equal((await request('/billing/checkout', { token: u.token, method: 'POST', body: { planId: 'annual' } })).status, 403);
  await saveFeatureState(features());
  await saveBilling({ ...DEFAULT_BILLING, premium: { courses: true } });
  r = await request('/courses', { token: u.token }); assert.equal(r.status, 402); assert.equal(r.data.code, 'premium_required');
  await saveBilling(DEFAULT_BILLING);
});
test('Paystack verifies raw signatures, amount/currency/owner, and duplicate activation', async () => {
  const u = await user(), reference = `smoke_${runId}`;
  await prisma.payment.create({ data: { userId: u.id, reference, plan: 'annual', amount: 4000, currency: 'NGN', status: 'pending', meta: { days: 365 } } });
  const event = { event: 'charge.success', data: { reference, amount: 400000, currency: 'NGN', status: 'success', customer: { email: u.email }, metadata: { userId: u.id, days: 999 } } };
  const webhook = (value, valid = true) => {
    const raw = JSON.stringify(value, null, 2); // Whitespace proves raw-body hashing.
    const signature = valid ? createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex') : 'invalid';
    return request('/payments/webhook/paystack', { method: 'POST', body: raw, headers: { 'x-paystack-signature': signature } });
  };
  assert.equal((await webhook(event, false)).status, 401);
  for (const change of [{ amount: 400001 }, { currency: 'USD' }, { metadata: { userId: 'wrong-user' } }, { reference: `unknown_${runId}` }]) {
    assert.equal((await webhook({ ...event, data: { ...event.data, ...change } })).status, 400);
  }
  const subscription = await webhook({ ...event, event: 'subscription.create' }); assert.equal(subscription.data.handled, false);
  assert.equal((await prisma.user.findUnique({ where: { id: u.id } })).plan, 'free');
  const activation = await webhook(event); assert.equal(activation.status, 200); assert.equal(activation.data.ok, true);
  const first = await prisma.subscription.findFirst({ where: { userId: u.id } });
  assert.ok(Math.abs(first.endsAt - first.startsAt - 365 * 86400000) < 1000);
  const racingReference = reference + '_race';
  await prisma.payment.create({ data: { userId: u.id, reference: racingReference, plan: 'annual', amount: 4000, currency: 'NGN', status: 'pending', meta: { days: 365 } } });
  const racingEvent = { ...event, data: { ...event.data, reference: racingReference } };
  const racing = await Promise.all([webhook(racingEvent), webhook(racingEvent), webhook(racingEvent)]);
  assert.ok(racing.every(r => r.status === 200));
  const extended = await prisma.subscription.findUnique({ where: { id: first.id } });
  assert.equal(extended.endsAt.getTime() - first.endsAt.getTime(), 365 * 86400000);
  const duplicates = await Promise.all([webhook(event), webhook(event), webhook(event)]);
  assert.ok(duplicates.every(r => r.status === 200 && r.data.duplicate));
  assert.equal(await prisma.subscription.count({ where: { userId: u.id } }), 1);
  assert.equal((await prisma.subscription.findUnique({ where: { id: first.id } })).endsAt.getTime(), extended.endsAt.getTime());
});
test('Paystack checkout uses server price; verify rejects mismatches and is idempotent', async () => {
  const u = await user(); let initialized, verifyData;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith('https://api.paystack.co/transaction/initialize')) {
      initialized = JSON.parse(init.body);
      return Response.json({ status: true, data: { authorization_url: 'https://checkout.paystack.com/test-only' } });
    }
    if (String(input).startsWith('https://api.paystack.co/transaction/verify/')) return Response.json({ status: true, data: verifyData });
    return originalFetch(input, init);
  };
  try {
    const checkout = await request('/billing/checkout', { token: u.token, method: 'POST', body: { planId: 'annual', amount: 1 } });
    assert.equal(checkout.status, 200); assert.equal(initialized.amount, 400000); assert.equal(initialized.currency, 'NGN');
    const reference = checkout.data.reference;
    verifyData = { reference, status: 'success', amount: 1, currency: 'NGN' };
    assert.equal((await request(`/billing/verify/${reference}`, { token: u.token })).status, 400);
    verifyData.amount = 400000; verifyData.currency = 'USD';
    assert.equal((await request(`/billing/verify/${reference}`, { token: u.token })).status, 400);
    verifyData.currency = 'NGN';
    assert.equal((await request(`/billing/verify/${reference}`, { token: u.token })).data.status, 'success');
    assert.equal((await request(`/billing/verify/${reference}`, { token: u.token })).data.status, 'success');
    assert.equal(await prisma.subscription.count({ where: { userId: u.id } }), 1);
  } finally { globalThis.fetch = originalFetch; }
});
test('vault PIN unlock, encrypted round trip, file size and concurrent quota enforcement', async () => {
  const u = await user();
  assert.equal((await request('/vault/pin', { token: u.token, method: 'POST', body: { pin: '482913' } })).status, 201);
  const unlock = await request('/vault/unlock', { token: u.token, method: 'POST', body: { pin: '482913' } });
  assert.equal(unlock.status, 200); const headers = { 'X-Vault-Token': unlock.data.vaultToken };
  const folder = await request('/vault/folders', { token: u.token, method: 'POST', headers, body: { name: 'Smoke documents' } }); assert.equal(folder.status, 201);
  const pdf = length => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(length - 9, 32)]);
  const upload = body => request(`/vault/folders/${folder.data.folder.id}/files`, { token: u.token, method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'smoke.pdf' }, body });
  const bytes = pdf(128), uploaded = await upload(bytes); assert.equal(uploaded.status, 201);
  const encrypted = await prisma.vaultFile.findUnique({ where: { id: uploaded.data.file.id } }); assert.notDeepEqual(Buffer.from(encrypted.data), bytes);
  const read = await originalFetch(base + `/vault/files/${encrypted.id}/content`, { headers: { Authorization: `Bearer ${u.token}`, ...headers } });
  assert.equal(read.status, 200); assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
  assert.equal((await upload(pdf(1100))).status, 413);
  const race = await Promise.all([upload(pdf(800)), upload(pdf(800))]); assert.deepEqual(race.map(r => r.status).sort(), [201, 413]);
});
test('unset Firebase push never stores tokens or errors for any alias', async () => {
  const u = await user();
  for (const path of ['/me/devices', '/notifications/device-token', '/notifications/fcm-token']) {
    const r = await request(path, { token: u.token, method: 'POST', body: {} });
    assert.equal(r.status, 200); assert.deepEqual(r.data, { ok: true, pushReady: false });
  }
  assert.equal(await prisma.deviceToken.count({ where: { userId: u.id } }), 0);
});
test('production CORS allows both sites, Capacitor and configured HTTPS origins', async () => {
  const child = spawn(process.execPath, ['-e', `require('./dist/lib/env').validateEnv();const app=require('./dist/app').default;const s=app.listen(0,'127.0.0.1',()=>process.send({port:s.address().port}));`], { env: { ...process.env, NODE_ENV: 'production', CORS_ORIGIN: 'https://extra.example,http://localhost:5173' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  try {
    const port = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('production CORS server timeout')), 10000);
      child.once('message', m => { clearTimeout(timeout); resolve(m.port); });
      child.once('exit', code => { clearTimeout(timeout); reject(new Error(`production CORS server exited ${code}`)); });
    });
    const url = `http://127.0.0.1:${port}/api/v1/health`;
    for (const origin of ['https://academicall.site', 'https://academicall.pages.dev', 'https://localhost', 'https://extra.example']) {
      const r = await originalFetch(url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' } });
      assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), origin);
    }
    for (const origin of ['http://localhost:5173', 'https://academicall.site.evil.example']) assert.equal((await originalFetch(url, { headers: { Origin: origin } })).status, 403);
  } finally { child.kill(); }
});

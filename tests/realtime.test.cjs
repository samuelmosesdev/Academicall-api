const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MemoryBus, RedisBus } = require('../dist/lib/realtimeBus');
test('memory bus publishes and unsubscribes', async () => {
  const bus = new MemoryBus(); let count = 0;
  const stop = bus.subscribe(() => count++);
  await bus.publish({ scope: 'scope', event: { type: 'test', data: {} } });
  stop(); await bus.publish({ authInvalidated: true });
  assert.equal(count, 1); bus.close();
});
test('Redis transports to another instance without duplicating local events', { skip: !process.env.REDIS_URL }, async () => {
  const a = new RedisBus(process.env.REDIS_URL), b = new RedisBus(process.env.REDIS_URL);
  const local = [], remote = [];
  a.subscribe(m => local.push(m)); b.subscribe(m => remote.push(m));
  try {
    await Promise.all([a.whenReady(), b.whenReady()]);
    const messages = [{ users: ['remote-user'], event: { type: 'group.message', data: { text: 'hello' } } }, { scope: 'programme', event: { type: 'programme.post', data: {} } }, { authInvalidated: true }];
    for (const m of messages) await a.publish(m);
    for (let i = 0; remote.length < 3 && i < 100; i++) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(local, messages); assert.deepEqual(remote, messages);
  } finally { a.close(); b.close(); }
});

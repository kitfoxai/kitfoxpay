const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const express = require('express');
const mount = require('./collect');
const { generateSign, verifySign } = require('./newpay');

function sign(fields, merchant) {
  const data = { ...fields, pid: merchant.pid, sign_type: 'MD5' };
  return new URLSearchParams({ ...data, sign: generateSign(data, merchant.key) });
}

async function fixture(t, network = 'bsc') {
  const key = () => randomBytes(24).toString('hex');
  const epay = { pid: '1001', key: key() };
  const collect = { origin: 'https://pay.example.org', newApi: 'https://api.example.org',
    pid: '2020', key: key(), network, fenPerToken: '720' };
  const server = { siteDomain: 'https://kit.example.org' };
  const order = { type: 'usdt', name: 'TUC10', device: 'pc', out_trade_no: 'USR8NOabc1231790000000',
    money: '72.01', notify_url: collect.newApi + '/api/user/epay/notify',
    return_url: collect.newApi + '/usage-logs' };
  const receipt = { type: order.type, name: order.name, out_trade_no: order.out_trade_no,
    money: '10.01', param: order.money, trade_no: 'a'.repeat(32), trade_status: 'TRADE_SUCCESS' };
  const f = { sent: [], ack: 'success', order, receipt, collect, epay, server,
    status: { ...receipt, code: 1, status: 1, pid: 2020, currency: 'USDT', network, collect_status: 'paid' } };
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  mount(app, { epay, server }, async (url, opts) => {
    f.sent.push({ url, opts });
    if (url.endsWith('/submit.php')) return new Response(null, {
      status: 303, headers: { location: f.location || collect.origin + '/pay/' + 'b'.repeat(32) }
    });
    if (url.endsWith('/api.php')) return Response.json(f.status);
    return new Response(f.ack);
  }, {
    COLLECT_ENABLED: '1', COLLECT_ORIGIN: collect.origin, COLLECT_NEW_API: collect.newApi,
    COLLECT_KEY: collect.key, COLLECT_PID: collect.pid, COLLECT_NETWORK: collect.network,
    COLLECT_FEN_PER_TOKEN: collect.fenPerToken
  });
  app.all('/submit.php', (req, res) => res.send('Jeepay'));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  f.base = 'http://127.0.0.1:' + http.address().port;
  f.submit = (changes = {}) => fetch(f.base + '/submit.php', {
    method: 'POST', body: sign({ ...order, ...changes }, epay), redirect: 'manual'
  });
  f.notify = (changes = {}) => fetch(f.base + '/collect/notify?' + sign({ ...receipt, ...changes }, collect));
  return f;
}

test('disabled by default, existing routes unaffected', async t => {
  mount(null, {}, null, {});
  const f = await fixture(t);
  assert.equal(await (await f.submit({ type: 'alipay' })).text(), 'Jeepay');
  assert.equal(f.sent.length, 0);
});

test('signed top-up, round up to token cents, confine redirects', async t => {
  const f = await fixture(t);
  assert.equal((await f.submit()).status, 303);
  const { url, opts } = f.sent[0];
  assert.equal(url, f.collect.origin + '/submit.php');
  const fields = Object.fromEntries(opts.body);
  assert.ok(verifySign(fields, f.collect.key));
  assert.equal(fields.param, '72.01');
  assert.equal(fields.money, '10.01');
  assert.equal(fields.notify_url, f.server.siteDomain + '/collect/notify');
  f.location = 'https://other.example.org/pay/' + '1'.repeat(32);
  assert.equal((await f.submit()).status, 400);
});

test('reject wrong signature, amounts, endpoints and mixed fields', async t => {
  const f = await fixture(t);
  const p = sign(f.order, f.epay);
  p.set('money', '1.00');
  assert.equal((await fetch(f.base + '/submit.php?' + p)).status, 400);
  for (const changes of [{ money: '0.00' }, { money: '1e2' }, { type: 'usdsp' },
    { notify_url: 'https://other.example.org' }, { name: 'TUC5&money=0' }, { extra: '1' }]) {
    assert.equal((await f.submit(changes)).status, 400);
  }
  assert.equal(f.sent.length, 0);
});

test('only a verified paid order reaches New API, preserve amount and references on retry', async t => {
  const f = await fixture(t);
  assert.equal((await f.notify({ money: '9.99' })).status, 503);
  assert.equal(f.sent.length, 0);
  f.status.status = 0;
  assert.equal((await f.notify()).status, 503);
  f.status.status = 1;
  assert.equal((await f.notify({ trade_no: 'c'.repeat(32) })).status, 503);
  assert.equal(f.sent.length, 2);
  f.ack = 'fail';
  assert.equal((await f.notify()).status, 503);
  f.ack = 'success';
  assert.equal(await (await f.notify()).text(), 'success');
  assert.equal(f.sent[3].url, f.sent[5].url);
  const url = new URL(f.sent[5].url);
  assert.equal(url.origin + url.pathname, f.order.notify_url);
  const p = Object.fromEntries(url.searchParams);
  assert.ok(verifySign(p, f.epay.key));
  assert.equal(p.money, f.order.money);
  assert.equal(p.out_trade_no, f.order.out_trade_no);
  assert.equal(p.trade_no, f.receipt.trade_no);
});

test('test network and browser returns cannot credit accounts', async t => {
  const f = await fixture(t, 'sp-testnet');
  assert.equal((await f.notify({ type: 'usdsp' })).status, 503);
  const r = await fetch(f.base + '/collect/return?status=1', { redirect: 'manual' });
  assert.equal(r.headers.get('location'), f.order.return_url);
  assert.equal(f.sent.length, 0);
});

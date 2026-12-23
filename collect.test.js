const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');
const express = require('express');
const mount = require('./collect');
const { generateSign, verifySign } = require('./newpay');

function sign(fields, merchant) {
  const data = { ...fields, pid: merchant.pid, sign_type: 'MD5' };
  return new URLSearchParams({ ...data, sign: generateSign(data, merchant.key) });
}

async function fixture(t, network = 'bsc', previous, rate = '720', database) {
  const key = () => randomBytes(24).toString('hex');
  const dir = previous?.dir ?? mkdtempSync(join(tmpdir(), 'kitfox-collect-'));
  const epay = previous?.epay ?? { pid: '1001', key: key() };
  const collect = { origin: 'https://pay.example.org', newApi: 'https://api.example.org',
    pid: '2020', key: previous?.collect.key ?? key(), network, fenPerToken: rate };
  const server = { siteDomain: 'https://kit.example.org' };
  const order = { type: network === 'bsc' ? 'usdt' : 'usdsp', name: 'TUC10', device: 'pc', out_trade_no: 'USR8NOabc1231790000000',
    money: '72.01', notify_url: collect.newApi + '/api/user/epay/notify',
    return_url: collect.newApi + '/usage-logs' };
  const receipt = { type: order.type, name: order.name, out_trade_no: order.out_trade_no,
    money: '10.01', param: 'KF1:72.01:720', trade_no: 'a'.repeat(32), trade_status: 'TRADE_SUCCESS' };
  const f = { dir, sent: [], ack: 'success', order, receipt, collect, epay, server,
    invoice: { code: 1, trade_no: receipt.trade_no, checkout_check: true,
      payurl: collect.origin + '/pay/' + 'b'.repeat(32) },
    status: { ...receipt, code: 1, status: 1, pid: 2020, currency: 'USDT', network, collect_status: 'paid' } };
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  const close = mount(app, { epay, server }, async (url, opts) => {
    f.sent.push({ url, opts });
    if (f.gateway && new URL(url).origin === collect.origin) {
      return fetch(f.gateway + new URL(url).pathname, opts);
    }
    if (url.endsWith('/mapi.php')) {
      if (f.timeout) throw new Error('lost response');
      return Response.json(f.invoice);
    }
    if (url.endsWith('/api.php')) return Response.json(f.status);
    if (f.pause) await f.pause;
    return new Response(f.ack);
  }, {
    COLLECT_ENABLED: '1', COLLECT_ORIGIN: collect.origin, COLLECT_NEW_API: collect.newApi,
    COLLECT_KEY: collect.key, COLLECT_PID: collect.pid, COLLECT_NETWORK: collect.network,
    COLLECT_FEN_PER_TOKEN: collect.fenPerToken, COLLECT_DB: database ?? join(dir, 'quotes.sqlite')
  });
  app.all('/submit.php', (req, res) => res.send('Jeepay'));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  f.stop = () => {
    if (!http.listening) return;
    http.close();
    close?.();
  };
  t.after(async () => {
    if (f.shutdown) await f.shutdown();
    f.stop();
    if (!previous) rmSync(dir, { recursive: true });
  });
  f.base = 'http://127.0.0.1:' + http.address().port;
  f.submit = (changes = {}) => fetch(f.base + '/submit.php', {
    method: 'POST', body: sign({ ...order, ...changes }, epay), redirect: 'manual'
  });
  f.notify = (changes = {}) => fetch(f.base + '/collect/notify?' + sign({ ...receipt, ...changes }, collect));
  f.checkout = (changes = {}, header = '1', merchant = collect) => fetch(f.base + '/collect/checkout', {
    method: 'POST', headers: { 'X-Collect-Checkout': header },
    body: sign({ type: order.type, money: receipt.money, trade_no: receipt.trade_no,
      out_trade_no: order.out_trade_no, trade_status: 'CHECKOUT', ...changes }, merchant)
  });
  return f;
}

test('disabled by default, existing routes unaffected', async t => {
  mount(null, {}, null, {});
  const f = await fixture(t);
  assert.equal(await (await f.submit({ type: 'alipay' })).text(), 'Jeepay');
  assert.equal(f.sent.length, 0);
});

test('missing private database pauses only Collect during upgrades', async t => {
  const f = await fixture(t, 'bsc', null, '720', '');
  assert.equal((await f.submit()).status, 503);
  assert.equal((await f.checkout()).status, 503);
  assert.equal((await f.notify()).status, 503);
  assert.equal(await (await f.submit({ type: 'wxpay' })).text(), 'Jeepay');
  assert.equal(f.sent.length, 0);
});

test('signed top-up, round up to token cents, confine redirects', async t => {
  const f = await fixture(t);
  assert.equal((await f.submit()).status, 303);
  const { url, opts } = f.sent[0];
  assert.equal(url, f.collect.origin + '/mapi.php');
  const fields = Object.fromEntries(opts.body);
  assert.ok(verifySign(fields, f.collect.key));
  assert.equal(fields.param, f.receipt.param);
  assert.equal(fields.money, '10.01');
  assert.equal(fields.notify_url, f.server.siteDomain + '/collect/notify');
  f.invoice.payurl = 'https://other.example.org/pay/' + '1'.repeat(32);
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
  assert.equal((await f.submit()).status, 303);
  f.sent.length = 0;
  assert.equal((await f.notify({ money: '9.99' })).status, 503);
  assert.equal(f.sent.length, 0);
  f.status.status = 0;
  assert.equal((await f.notify()).status, 503);
  f.status.status = 1;
  assert.equal((await f.notify({ trade_no: 'c'.repeat(32) })).status, 503);
  f.status.param = 'KF1:72.01:700';
  assert.equal((await f.notify()).status, 503);
  f.status.param = f.receipt.param;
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
  assert.equal((await f.submit()).status, 303);
  assert.equal(await (await f.checkout()).text(), 'payable');
  assert.equal((await f.notify({ type: 'usdsp' })).status, 503);
  const r = await fetch(f.base + '/collect/return?status=1', { redirect: 'manual' });
  assert.equal(r.headers.get('location'), f.order.return_url);
  assert.equal(f.sent.length, 1);
});

test('existing references retain their original quote across a restart and a rate change', async t => {
  const f = await fixture(t);
  assert.equal((await f.submit()).status, 303);
  f.stop();
  const g = await fixture(t, 'bsc', f, '600');
  assert.equal((await g.submit()).status, 303);
  assert.equal(String(g.sent[0].opts.body), String(f.sent[0].opts.body));
  assert.equal(await (await g.checkout()).text(), 'payable');
  assert.equal((await g.notify({ money: '12.01', param: 'KF1:72.01:600' })).status, 503);
  assert.equal(await (await g.notify()).text(), 'success');
  assert.equal(new URL(g.sent[2].url).searchParams.get('money'), '72.01');
  g.invoice.trade_no = '2'.repeat(32);
  assert.equal((await g.submit({ out_trade_no: 'USR8NOnew' })).status, 303);
  assert.equal(g.sent[3].opts.body.get('money'), '12.01');
  assert.equal(g.sent[3].opts.body.get('param'), 'KF1:72.01:600');
});

test('loss of a creation response keeps the quote and retries only the original request', async t => {
  const f = await fixture(t);
  f.timeout = true;
  assert.equal((await f.submit()).status, 502);
  assert.equal((await f.checkout()).status, 503);
  f.stop();
  const g = await fixture(t, 'bsc', f, '800');
  for (const fields of [{ money: '71.00' }, { name: 'TUC11' }]) {
    assert.equal((await g.submit(fields)).status, 400);
  }
  assert.equal(g.sent.length, 0);
  assert.equal((await g.submit()).status, 303);
  assert.equal(String(g.sent[0].opts.body), String(f.sent[0].opts.body));
  g.invoice.trade_no = '3'.repeat(32);
  assert.equal((await g.submit()).status, 400);
  assert.equal(await (await g.checkout()).text(), 'payable');
});

test('checkout requires a signed POST, a bound transaction, matching amount and method', async t => {
  const f = await fixture(t);
  assert.equal(await (await f.checkout()).text(), 'blocked');
  f.invoice.checkout_check = false;
  assert.equal((await f.submit()).status, 400);
  assert.equal((await f.checkout()).status, 503);
  f.invoice.checkout_check = true;
  assert.equal((await f.submit()).status, 303);
  assert.equal((await f.checkout({}, '0')).status, 400);
  assert.equal((await f.checkout({}, '1', { ...f.collect, key: f.epay.key })).status, 400);
  assert.equal((await f.checkout({ trade_status: 'TRADE_SUCCESS' })).status, 400);
  assert.equal((await fetch(f.base + '/collect/checkout')).status, 404);
  for (const fields of [{ money: '10.02' }, { type: 'usdsp' }, { trade_no: 'e'.repeat(32) }]) {
    assert.equal(await (await f.checkout(fields)).text(), 'blocked');
  }
  assert.equal(await (await f.checkout()).text(), 'payable');
  assert.equal(f.sent.length, 2);
});

test('untracked and legacy notifications remain unacknowledged for reconciliation', async t => {
  const f = await fixture(t);
  assert.equal((await f.notify()).status, 503);
  assert.equal((await f.notify({ param: '72.01' })).status, 503);
  assert.equal(f.sent.length, 0);
  await f.submit();
  assert.equal((await f.notify({ param: '72.01' })).status, 503);
  assert.equal(f.sent.length, 1);
  f.stop();
  const g = await fixture(t, 'sp-testnet', f);
  assert.equal((await g.submit()).status, 503);
  assert.equal((await g.checkout()).status, 503);
  assert.equal(await (await g.submit({ type: 'alipay' })).text(), 'Jeepay');
  assert.equal(g.sent.length, 0);
});

test('parallel callbacks share one delivery and subsequent restarts remember the acknowledgement', async t => {
  const f = await fixture(t);
  assert.equal((await f.submit()).status, 303);
  let release;
  f.pause = new Promise(resolve => { release = resolve; });
  const replies = [f.notify(), f.notify()];
  await new Promise(resolve => setTimeout(resolve, 25));
  release();
  for (const r of await Promise.all(replies)) assert.equal(await r.text(), 'success');
  assert.equal(f.sent.length, 3);
  f.stop();
  const g = await fixture(t, 'bsc', f, '710');
  assert.equal(await (await g.notify()).text(), 'success');
  assert.equal((await g.submit()).status, 400);
  assert.equal(await (await g.checkout()).text(), 'blocked');
  assert.equal(g.sent.length, 0);
});

test('round trip with an unpacked Collect EPay gateway', { skip: !process.env.EPAY_DIR }, async t => {
  const gatewayFile = name => pathToFileURL(join(process.env.EPAY_DIR, name)).href;
  const { gateway } = await import(gatewayFile('gateway.js'));
  const { configuration } = await import(gatewayFile('protocol.js'));
  const f = await fixture(t);
  const cfg = configuration({
    EPAY_NETWORK: f.collect.network, EPAY_PID: f.collect.pid, EPAY_KEY: f.collect.key,
    EPAY_ORIGIN: f.collect.origin, EPAY_DB: join(f.dir, 'gateway.sqlite'),
    EPAY_TREASURY: '0x' + '2'.repeat(40), EPAY_NOTIFY_URL: f.server.siteDomain + '/collect/notify',
    EPAY_RETURN_URL: f.server.siteDomain + '/collect/return', EPAY_CHECKOUT_URL: f.server.siteDomain + '/collect/checkout'
  });
  let time = Date.now(), created = 0, paid = false;
  const receipts = [];
  const gw = gateway(cfg, {
    async createOrder({ channel, amount }) {
      created++;
      return { id: 'test', network: cfg.network, channel, amount, treasury: cfg.treasury,
        address: '0x' + '1'.repeat(40), expiresAt: time + 600000, symbol: 'USDT', token: '0x' + '3'.repeat(40) };
    },
    async checkOrder() {
      return { paid, status: paid ? 'paid' : 'pending', paymentObserved: paid };
    }
  }, {
    now: () => time,
    async preflight(url, body) {
      const reply = await fetch(f.base + url.pathname, { method: 'POST', body: new URLSearchParams(body),
        headers: { 'X-Collect-Checkout': '1' } });
      return reply.text();
    },
    async deliver(url) {
      const reply = await fetch(f.base + url.pathname + url.search);
      receipts.push(await reply.text());
      return receipts.at(-1) === 'success';
    }
  });
  f.shutdown = () => gw.close();
  gw.server.listen(0, '127.0.0.1');
  await once(gw.server, 'listening');
  f.gateway = 'http://127.0.0.1:' + gw.server.address().port;
  const first = await f.submit();
  assert.equal(first.status, 303);
  const location = first.headers.get('location');
  assert.equal((await f.submit()).headers.get('location'), location);
  assert.equal(created, 1);
  const copy = f.gateway + new URL(location).pathname + '?copy';
  assert.equal((await (await fetch(copy)).json()).payable, true);
  paid = true;
  f.ack = 'fail';
  time += 31000;
  await gw.tick();
  time += 1000;
  await gw.tick();
  assert.deepEqual(receipts, ['fail']);
  f.ack = 'success';
  time += 120000;
  await gw.tick();
  assert.deepEqual(receipts, ['fail', 'success']);
  const attempts = f.sent.filter(item => new URL(item.url).origin === f.collect.newApi);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].url, attempts[1].url);
  const payload = Object.fromEntries(new URL(attempts[0].url).searchParams);
  assert.ok(verifySign(payload, f.epay.key));
  assert.equal(payload.money, f.order.money);
  assert.equal(payload.out_trade_no, f.order.out_trade_no);
  assert.equal((await (await fetch(copy)).json()).payable, false);
});

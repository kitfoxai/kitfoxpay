const { generateSign, verifySign } = require('./newpay');

class InvalidTransaction extends Error {}

function check(condition) {
  if (!condition) throw new InvalidTransaction('Invalid Collect transaction');
}

function origin(value) {
  check(/^https:\/\/[a-z0-9.-]+$/.test(value) && new URL(value).origin === value);
  return value;
}

function verify(fields, merchant, keys) {
  const expected = keys.split(' ').concat(['pid', 'sign', 'sign_type']);
  check(Object.keys(fields).length === expected.length &&
    expected.every(k => Object.hasOwn(fields, k) && typeof fields[k] === 'string' &&
      fields[k] && !/[&\x00-\x1f\x7f]/.test(fields[k])));
  check(fields.pid === String(merchant.pid) && fields.sign_type === 'MD5' &&
    /^[a-f0-9]{32}$/.test(fields.sign) && verifySign(fields, merchant.key));
  check(/^USR[1-9]\d*NO[a-zA-Z0-9]+$/.test(fields.out_trade_no) && fields.out_trade_no.length <= 64);
  if (expected.includes('name')) check(/^TUC[1-9]\d{0,18}$/.test(fields.name));
}

function signed(fields, merchant) {
  const data = { ...fields, pid: String(merchant.pid), sign_type: 'MD5' };
  return new URLSearchParams({ ...data, sign: generateSign(data, merchant.key) });
}

function quote(money, rate) {
  check(/^(0|[1-9]\d{0,11})\.\d{2}$/.test(money) && money !== '0.00');
  const cents = BigInt(money.replace('.', ''));
  const divisor = BigInt(rate);
  const units = (cents * 100n + divisor - 1n) / divisor;
  check(units < 100000000000000n);
  return (units / 100n) + '.' + String(units % 100n).padStart(2, '0');
}

function openLedger(file, identity) {
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  check(file && path.isAbsolute(file) &&
    !path.resolve(file).startsWith(path.join(__dirname, 'public') + path.sep));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS collect_site (id INTEGER PRIMARY KEY, identity TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collect_topups (
        reference TEXT PRIMARY KEY, name TEXT NOT NULL, cny TEXT NOT NULL, rate TEXT NOT NULL,
        amount TEXT NOT NULL, trade TEXT UNIQUE, acknowledged INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL DEFAULT (unixepoch())
      );`);
    db.prepare('INSERT OR IGNORE INTO collect_site VALUES (1,?)').run(identity);
    check(db.prepare('SELECT identity FROM collect_site WHERE id=1').get().identity === identity);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function snapshot(row) {
  return ['KF1', row.cny, row.rate].join(':');
}

function mountCollect(app, config, request, env = process.env) {
  if (env.COLLECT_ENABLED !== '1') return;
  try {
    return register(app, config, request, env);
  } catch {
    console.error('Collect unavailable. Check private database and merchant configuration.');
    const unavailable = (req, res) => res.set('Cache-Control', 'no-store').status(503).send('fail');
    app.all('/submit.php', (req, res, next) => {
      const reserved = [req.query.type, req.body?.type].some(t =>
        t !== undefined && (typeof t !== 'string' || t === 'usdt' || t === 'usdsp'));
      return reserved ? unavailable(req, res) : next();
    });
    app.all(['/collect/notify', '/collect/checkout', '/collect/return'], unavailable);
  }
}

function register(app, config, request, env) {
  const c = {
    origin: env.COLLECT_ORIGIN,
    newApi: env.COLLECT_NEW_API,
    pid: env.COLLECT_PID,
    key: env.COLLECT_KEY,
    network: env.COLLECT_NETWORK,
    fenPerToken: env.COLLECT_FEN_PER_TOKEN
  };
  request = request || fetch;
  const upstream = config.epay;
  const gateway = origin(c.origin);
  const store = origin(c.newApi);
  const host = origin(config.server.siteDomain);
  check(new Set([gateway, store, host]).size === 3);
  check(['bsc', 'sp-testnet'].includes(c.network) && /^[1-9]\d{0,8}$/.test(c.fenPerToken));
  check(/^[1-9]\d{0,11}$/.test(c.pid) && /^[!-~]{32,128}$/.test(c.key) &&
    upstream.pid && upstream.key && upstream.key !== c.key);
  const type = c.network === 'bsc' ? 'usdt' : 'usdsp';
  const db = openLedger(env.COLLECT_DB, JSON.stringify([gateway, host, store, c.pid, c.network, String(upstream.pid)]));
  const byRef = db.prepare('SELECT * FROM collect_topups WHERE reference=?');
  const insert = db.prepare(`INSERT INTO collect_topups (reference,name,cny,rate,amount)
    VALUES (?,?,?,?,?) ON CONFLICT(reference) DO NOTHING`);
  const bind = db.prepare(`UPDATE collect_topups SET trade=? WHERE reference=?
    AND (trade IS NULL OR trade=?) AND acknowledged=0`);
  const delivered = db.prepare('UPDATE collect_topups SET acknowledged=1 WHERE reference=? AND trade=?');
  const forwarding = new Map();
  const notify = store + '/api/user/epay/notify';
  const back = store + '/usage-logs';
  const options = (timeout = 3200) => ({ redirect: 'manual', signal: AbortSignal.timeout(timeout) });

  app.all('/submit.php', async (req, res, next) => {
    const p = req.method === 'GET' ? req.query : req.body;
    const types = [req.query.type, req.body?.type];
    if (types.some(t => t !== undefined && typeof t !== 'string')) return res.sendStatus(400);
    if (!types.some(t => ['usdt', 'usdsp'].includes(t))) return next();
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer');
    try {
      check(req.method === 'GET' || (req.method === 'POST' &&
        req.is('application/x-www-form-urlencoded') && !Object.keys(req.query).length));
      verify(p, upstream, 'type out_trade_no name money notify_url return_url device');
      check(p.type === type && p.device === 'pc' && p.notify_url === notify && p.return_url === back);
      if (!byRef.get(p.out_trade_no)) {
        insert.run(p.out_trade_no, p.name, p.money, c.fenPerToken, quote(p.money, c.fenPerToken));
      }
      const row = byRef.get(p.out_trade_no);
      check(!row.acknowledged && row.name === p.name && row.cny === p.money);
      const body = signed({
        type, out_trade_no: p.out_trade_no, name: row.name, param: snapshot(row),
        money: row.amount, clientip: req.socket.remoteAddress, notify_url: host + '/collect/notify',
        return_url: host + '/collect/return'
      }, c);
      const response = await request(gateway + '/mapi.php', { ...options(15000), method: 'POST', body });
      if (response.status !== 200) return res.sendStatus(502);
      const result = await response.json();
      check(result.code === 1 && result.checkout_check === true && typeof result.trade_no === 'string' &&
        /^[a-f0-9]{32}$/.test(result.trade_no) && result.payurl?.startsWith(gateway + '/pay/') &&
        /^[a-f0-9]{32}$/.test(result.payurl.slice(gateway.length + 5)));
      check(bind.run(result.trade_no, row.reference, result.trade_no).changes === 1);
      res.redirect(303, result.payurl);
    } catch (error) {
      res.sendStatus(error instanceof InvalidTransaction ? 400 : 502);
    }
  });

  app.post('/collect/checkout', (req, res) => {
    res.set('Cache-Control', 'no-store').type('text/plain');
    try {
      check(req.get('X-Collect-Checkout') === '1' && req.is('application/x-www-form-urlencoded') &&
        !Object.keys(req.query).length);
      const p = req.body;
      verify(p, c, 'type out_trade_no trade_no money trade_status');
      check(p.trade_status === 'CHECKOUT' && /^[a-f0-9]{32}$/.test(p.trade_no));
      const row = byRef.get(p.out_trade_no);
      if (row && !row.trade) return res.status(503).send('retry');
      const payable = row && !row.acknowledged && row.trade === p.trade_no &&
        p.type === type && row.amount === p.money;
      res.send(payable ? 'payable' : 'blocked');
    } catch (error) {
      res.status(error instanceof InvalidTransaction ? 400 : 503).send('fail');
    }
  });

  app.get('/collect/return', (req, res) => {
    res.set('Referrer-Policy', 'no-referrer').redirect(303, back);
  });

  async function forward(p, row) {
    const body = signed({ act: 'order', trade_no: row.trade, out_trade_no: row.reference }, c);
    const result = await request(gateway + '/api.php', { ...options(), method: 'POST', body });
    check(result.status === 200);
    const order = await result.json();
    check(order.code === 1 && order.status === 1 && order.collect_status === 'paid' &&
      order.network === 'bsc' && order.currency === 'USDT' && String(order.pid) === p.pid);
    check(['type', 'out_trade_no', 'trade_no', 'name', 'money', 'param'].every(k => order[k] === p[k]));
    const params = signed({ type, trade_no: row.trade, out_trade_no: row.reference,
      name: row.name, money: row.cny, trade_status: 'TRADE_SUCCESS' }, upstream);
    const ack = await request(notify + '?' + params, options());
    check(ack.status === 200 && (await ack.text()).trim() === 'success');
    check(delivered.run(row.reference, row.trade).changes === 1);
  }

  app.get('/collect/notify', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const p = req.query;
      check(c.network === 'bsc');
      verify(p, c, 'type out_trade_no trade_no name money param trade_status');
      const row = byRef.get(p.out_trade_no);
      check(p.type === type && p.trade_status === 'TRADE_SUCCESS' && row && row.trade === p.trade_no &&
        row.name === p.name && row.amount === p.money && snapshot(row) === p.param);
      if (!row.acknowledged) {
        if (!forwarding.has(row.reference)) {
          forwarding.set(row.reference, forward(p, row).finally(() => forwarding.delete(row.reference)));
        }
        await forwarding.get(row.reference);
      }
      res.send('success');
    } catch {
      res.status(503).send('fail');
    }
  });
  return () => db.close();
}

module.exports = mountCollect;

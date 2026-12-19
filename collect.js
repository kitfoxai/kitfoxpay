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
  check(/^TUC[1-9]\d{0,18}$/.test(fields.name));
}

function signed(fields, merchant) {
  const data = { ...fields, pid: String(merchant.pid), sign_type: 'MD5' };
  return new URLSearchParams({ ...data, sign: generateSign(data, merchant.key) });
}

function quote(money, rate) {
  check(/^(0|[1-9]\d{0,11})\.\d{2}$/.test(money) && money !== '0.00');
  const cents = BigInt(money.replace('.', ''));
  const units = (cents * 100n + rate - 1n) / rate;
  check(units < 100000000000000n);
  return (units / 100n) + '.' + String(units % 100n).padStart(2, '0');
}

function mountCollect(app, config, request, env = process.env) {
  if (env.COLLECT_ENABLED !== '1') return;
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
  const rate = BigInt(c.fenPerToken);
  const type = c.network === 'bsc' ? 'usdt' : 'usdsp';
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
      const body = signed({
        type, out_trade_no: p.out_trade_no, name: p.name, param: p.money,
        money: quote(p.money, rate), notify_url: host + '/collect/notify',
        return_url: host + '/collect/return'
      }, c);
      const response = await request(gateway + '/submit.php', { ...options(15000), method: 'POST', body });
      if (response.status !== 303) return res.sendStatus(502);
      const location = response.headers.get('location');
      check(location?.startsWith(gateway + '/pay/') && /^[a-f0-9]{32}$/.test(location.slice(gateway.length + 5)));
      res.redirect(303, location);
    } catch (error) {
      res.sendStatus(error instanceof InvalidTransaction ? 400 : 502);
    }
  });

  app.get('/collect/return', (req, res) => {
    res.set('Referrer-Policy', 'no-referrer').redirect(303, back);
  });

  app.get('/collect/notify', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const p = req.query;
      check(c.network === 'bsc');
      verify(p, c, 'type out_trade_no trade_no name money param trade_status');
      check(p.type === type && p.trade_status === 'TRADE_SUCCESS' &&
        /^[a-f0-9]{32}$/.test(p.trade_no) && quote(p.param, rate) === p.money);
      const body = signed({ act: 'order', trade_no: p.trade_no, out_trade_no: p.out_trade_no }, c);
      const result = await request(gateway + '/api.php', { ...options(), method: 'POST', body });
      check(result.status === 200);
      const order = await result.json();
      check(order.code === 1 && order.status === 1 && order.collect_status === 'paid' &&
        order.network === 'bsc' && order.currency === 'USDT' && String(order.pid) === p.pid);
      check(['type', 'out_trade_no', 'trade_no', 'name', 'money', 'param'].every(k => order[k] === p[k]));
      const params = signed({ type, trade_no: p.trade_no, out_trade_no: p.out_trade_no,
        name: p.name, money: p.param, trade_status: 'TRADE_SUCCESS' }, upstream);
      const ack = await request(notify + '?' + params, options());
      check(ack.status === 200 && (await ack.text()).trim() === 'success');
      res.send('success');
    } catch {
      res.status(503).send('fail');
    }
  });
}

module.exports = mountCollect;

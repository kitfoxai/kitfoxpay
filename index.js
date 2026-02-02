const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');
const session = require('express-session');
const JeepayClient = require('./jeepay/jeepay');
const AlipayClient = require('./alipay/alipay');
const EpayAdapter = require('./epay');
const config = require('./config');
const { router: jeepayRouter, initJeepayClient } = require('./jeepay');
const { adminRouter, configRouter } = require('./admin');
const testRouter = require('./test');

const app = express();
const PORT = config.server.port;

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// 信任反向代理（nginx等）
app.set('trust proxy', true);

app.use(cors({
  origin: true,
  credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Session 配置
app.use(session({
  secret: 'kitfoxpay-admin-secret-key-' + Date.now(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false, 
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000 
  }
}));

app.use(express.static(path.join(__dirname, 'public')));

// Choose Payment Client
let payClient;
let mode = 'Jeepay';

if (config.alipay && config.alipay.appId) {
    mode = 'Alipay';
    payClient = new AlipayClient({
        appId: config.alipay.appId,
        privateKey: config.alipay.privateKey,
        alipayPublicKey: config.alipay.alipayPublicKey
    });
} else {
    payClient = new JeepayClient({
        baseUrl: config.jeepay.baseUrl,
        mchNo: config.jeepay.mchNo,
        appId: config.jeepay.appId,
        privateKey: config.jeepay.privateKey
    });
    initJeepayClient(payClient);
}

const serverHost = config.server.siteDomain;

const epayAdapter = new EpayAdapter({
  jeepayClient: payClient,
  key: config.epay.key,
  serverHost: serverHost,
  pid: config.epay.pid 
});

// ========== 基础路由 ==========

app.get('/', (req, res) => {
  if (req.headers.accept && req.headers.accept.includes('application/json')) {
    res.json({ 
      message: `KitfoxPay (${mode} Mode) API 服务运行中`,
      status: 'success',
      version: '1.0.0',
      configUrl: '/index.html'
    });
  } else {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'healthy',
    timestamp: new Date().toISOString(),
    config: {
      mode: mode,
      appId: mode === 'Alipay' ? config.alipay.appId : config.jeepay.appId
    }
  });
});

app.use('/api/admin', adminRouter);
app.use('/api/config', configRouter);
app.use('/api/test', testRouter);

if (mode === 'Jeepay') {
    app.use("/api/jeepay", jeepayRouter);
}

function getRequestParams(req) {
  return { ...req.query, ...req.body };
}

function handleErrorResponse(error, epayAdapter, res) {
  console.error('易支付 接口处理失败:', error);
  const errorResponse = {
    code: -1,
    msg: error.message || '接口处理失败',
    data: null
  };
  if (epayAdapter && epayAdapter._generateResponseSign) {
    errorResponse.sign = epayAdapter._generateResponseSign({ code: errorResponse.code, msg: errorResponse.msg });
    errorResponse.sign_type = 'MD5';
  }
  res.json(errorResponse);
}

app.all('/mapi.php', async (req, res) => {
  try {
    const params = getRequestParams(req);
    const result = await epayAdapter.createOrder(params);
    res.json(result);
  } catch (error) {
    handleErrorResponse(error, epayAdapter, res);
  }
});

app.all('/submit.php', async (req, res) => {
  try {
    const params = getRequestParams(req);
    const result = await epayAdapter.submitOrder(params);
    if (result.code === 1 && result.data && result.data.form) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(result.data.form);
    } else {
      res.json(result);
    }
  } catch (error) {
    handleErrorResponse(error, epayAdapter, res);
  }
});

app.all('/api.php', async (req, res) => {
  try {
    const params = getRequestParams(req);
    const act = params.act;
    if (!act) return res.json({ code: -1, msg: '缺少参数: act', data: null });

    switch (act) {
      case 'order':
        return res.json(await epayAdapter.queryOrder(params));
      case 'orders':
        return res.json(await epayAdapter.queryOrders(params));
      case 'refund':
        return res.json(await epayAdapter.refundOrder(params));
      case 'query':
        return res.json(await epayAdapter.queryMerchant(params));
      case 'settle':
        return res.json(await epayAdapter.querySettle(params));
      default:
        return res.json({ code: -1, msg: `不支持的 act 参数: ${act}`, data: null });
    }
  } catch (error) {
    handleErrorResponse(error, epayAdapter, res);
  }
});

app.post('/api/payment/notify', async (req, res) => {
  try {
    const notifyData = req.body;
    if (!payClient.verifyNotify(notifyData)) {
      console.error(`${mode} 支付通知签名验证失败:`, notifyData);
      return res.send('fail');
    }

    let jeepayNotify;
    if (mode === 'Alipay') {
        let state = '0';
        if (notifyData.trade_status === 'TRADE_SUCCESS' || notifyData.trade_status === 'TRADE_FINISHED') {
            state = '2';
        } else if (notifyData.trade_status === 'TRADE_CLOSED') {
            state = '3';
        }
        jeepayNotify = {
            payOrderId: notifyData.trade_no,
            mchOrderNo: notifyData.out_trade_no,
            amount: Math.round(parseFloat(notifyData.total_amount) * 100),
            state: state,
            extParam: notifyData.passback_params || '',
            wayCode: 'alipay'
        };
    } else {
        jeepayNotify = notifyData;
    }

    const epayNotify = epayAdapter.handleNotify(jeepayNotify);
    let notifyUrl = null;
    if (jeepayNotify.extParam) {
      try {
        let rawExtParam = jeepayNotify.extParam;
        try { if (rawExtParam.includes('%')) rawExtParam = decodeURIComponent(rawExtParam); } catch(e) {}
        const extParamObj = JSON.parse(rawExtParam);
        notifyUrl = extParamObj.epay_notify_url || null;
      } catch (e) { console.warn('extParam 解析失败:', e.message); }
    }

    if (notifyUrl) {
      try {
        await axios.get(notifyUrl, { params: epayNotify, timeout: 10000 });
      } catch (forwardError) {
        console.error('支付通知转发失败:', { notifyUrl, error: forwardError.message });
      }
    }
    res.send('success');
  } catch (error) {
    console.error('处理支付通知失败:', error);
    res.send('fail');
  }
});

app.post('/api/refund/notify', async (req, res) => {
  try {
    const refundNotify = req.body;
    if (!payClient.verifyNotify(refundNotify)) {
      console.error(`${mode} 退款通知签名验证失败:`, refundNotify);
      return res.send('fail');
    }
    const epayNotify = epayAdapter.handleRefundNotify(refundNotify);
    let notifyUrl = null;
    if (refundNotify.extParam) {
      try {
        const extParamObj = JSON.parse(refundNotify.extParam);
        notifyUrl = extParamObj.epay_notify_url || null;
      } catch (e) { }
    }
    if (notifyUrl) {
      try {
        await axios.get(notifyUrl, { params: epayNotify, timeout: 10000 });
      } catch (forwardError) { }
    }
    res.send('success');
  } catch (error) {
    res.send('fail');
  }
});

app.listen(PORT, config.server.host, () => {
  console.log(`=================================`);
  console.log(`KitfoxPay 服务已启动 [模式: ${mode}]`);
  console.log(`绑定地址: ${config.server.host}:${PORT}`);
  console.log(`服务地址: ${serverHost}`);
  console.log(`=================================`);
});
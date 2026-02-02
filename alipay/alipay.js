const { AlipaySdk, AlipayFormData } = require('alipay-sdk');
const fs = require('fs');
const path = require('path');

class AlipayClient {
  constructor(config) {
    this.appId = config.appId;
    
    // Support both direct PEM string in config or external PEM files
    try {
        const privateKeyPath = path.join(__dirname, '../private_key.pem');
        const alipayPublicKeyPath = path.join(__dirname, '../alipay_public_key.pem');
        
        if (fs.existsSync(privateKeyPath)) {
            this.privateKey = fs.readFileSync(privateKeyPath, 'ascii');
        } else {
            this.privateKey = this._formatKey(config.privateKey, 'PRIVATE KEY');
        }

        if (fs.existsSync(alipayPublicKeyPath)) {
            this.alipayPublicKey = fs.readFileSync(alipayPublicKeyPath, 'ascii');
        } else {
            this.alipayPublicKey = this._formatKey(config.alipayPublicKey, 'PUBLIC KEY');
        }
    } catch (e) {
        console.error('Error loading Alipay keys:', e.message);
        this.privateKey = this._formatKey(config.privateKey, 'PRIVATE KEY');
        this.alipayPublicKey = this._formatKey(config.alipayPublicKey, 'PUBLIC KEY');
    }
    
    this.alipaySdk = new AlipaySdk({
      appId: this.appId,
      privateKey: this.privateKey,
      alipayPublicKey: this.alipayPublicKey,
      gateway: 'https://openapi.alipay.com/gateway.do',
    });
  }

  _formatKey(key, type) {
    if (!key) return '';
    if (key.includes('BEGIN')) return key;
    const lines = key.match(/.{1,64}/g).join('\n');
    return `-----BEGIN ${type}-----\n${lines}\n-----END ${type}-----`;
  }

  /**
   * Unified Order - Generates Payment URL
   */
  async unifiedOrder(orderParams) {
    const formData = new AlipayFormData();
    formData.setMethod('get');
    
    const totalAmount = (orderParams.amount / 100).toFixed(2);
    
    formData.addField('notifyUrl', orderParams.notifyUrl);
    formData.addField('returnUrl', orderParams.returnUrl);
    
    let passbackParams = orderParams.extParam;
    if (passbackParams) {
        passbackParams = encodeURIComponent(passbackParams);
    }

    formData.addField('bizContent', {
      outTradeNo: orderParams.mchOrderNo,
      productCode: 'FAST_INSTANT_TRADE_PAY',
      totalAmount: totalAmount,
      subject: orderParams.subject,
      body: orderParams.body,
      passback_params: passbackParams
    });

    const result = await this.alipaySdk.pageExec(
      'alipay.trade.page.pay',
      { method: 'GET' },
      { formData: formData }
    );

    return {
      payUrl: result,
      payOrderId: orderParams.mchOrderNo,
    };
  }

  /**
   * Query Order
   */
  async queryOrder(queryParams) {
    const outTradeNo = queryParams.mchOrderNo;
    
    try {
      const result = await this.alipaySdk.exec('alipay.trade.query', {
        bizContent: { out_trade_no: outTradeNo }
      });

      let state = '0';
      const status = result.tradeStatus;
      
      if (status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED') {
        state = '2';
      } else if (status === 'TRADE_CLOSED') {
        state = '6';
      } else if (status === 'WAIT_BUYER_PAY') {
        state = '1';
      }

      return {
        payOrderId: result.tradeNo,
        mchOrderNo: result.outTradeNo,
        amount: Math.round(parseFloat(result.totalAmount) * 100),
        state: state,
        successTime: result.sendPayDate
      };
    } catch (err) {
      console.error('Alipay query error', err);
      throw err;
    }
  }

  verifyNotify(params) {
    return this.alipaySdk.checkNotifySign(params);
  }

  async refundOrder(params) {
      const result = await this.alipaySdk.exec('alipay.trade.refund', {
          bizContent: {
              out_trade_no: params.mchOrderNo,
              refund_amount: (params.refundAmount / 100).toFixed(2),
              refund_reason: params.refundReason,
              out_request_no: params.mchRefundNo
          }
      });

      if (result.code === '10000' && result.fundChange === 'Y') {
           return {
               refundOrderId: params.mchRefundNo,
               payOrderId: params.payOrderId,
               mchRefundNo: params.mchRefundNo,
               refundAmount: params.refundAmount,
               state: '2'
           }
      } else {
          throw new Error(result.subMsg || result.msg || 'Refund failed');
      }
  }

    async closeOrder() {}
}

module.exports = AlipayClient;

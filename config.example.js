/**
 * 配置示例模板
 * 复制本文件为 config.js 并填入真实配置
 */

module.exports = {
  // ========== Jeepay 支付平台配置 ==========
  jeepay: {
    baseUrl: 'https://pay.jeepay.vip',   // Jeepay API 基础地址
    mchNo: '你的商户号',
    appId: '你的应用ID',
    privateKey: '你的商户私钥'
  },
  // 直接接入支付宝配置 (可选，若配置则优先使用支付宝模式)
  alipay: {
    appId: '你的支付宝应用ID',
    privateKey: '你的支付宝应用私钥',
    alipayPublicKey: '支付宝公钥'
  },
  epay: {
    pid: '你的易支付商户ID',
    key: '你的易支付密钥'                 // MD5 签名密钥
  },

  // ========== 服务器配置 ==========
  server: {
    host: '0.0.0.0',                      // 绑定 IP（0.0.0.0 监听全部网卡）
    port: 9219,                           // 监听端口
    siteDomain: 'http://localhost:9219'   // 对外访问域名（用于回调/跳转）
  },

  // ========== 管理后台配置 ==========
  admin: {
    password: '请修改为安全密码'
  }
};

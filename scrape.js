const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// ==================== 查询地址 ====================

const urls = [
  {
    name: 'iptv',
    url: 'https://fofa.info/result?qbase64=c2VydmVyPSJ1ZHB4eSIgJiYgY2l0eT0iQmVpamluZyIgJiYgKGFzbj0iNDgwOCIgfHwgYXNuPSI0ODM3Iik=',
  },
  {
    name: 'iptvdl',
    url: 'https://fofa.info/result?qbase64=c2VydmVyPSJ1ZHB4eSIgJiYgY2l0eT0iRGFsaWFuIiAmJiBwcm90b2NvbCE9Imh0dHAi',
  },
];

// ==================== 参数配置 ====================

const MAX_RETRIES = 3;

const MIN_INTERVAL_MS = 12000;
const MAX_INTERVAL_MS = 20000;

const RETRY_MIN_WAIT_MS = 30000;
const RETRY_MAX_WAIT_MS = 60000;

// 新增：页面加载后等待30秒
const PAGE_WAIT_MS = 30000;

// ==================== 工具函数 ====================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomInterval(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}

// URL 脱敏，不输出查询参数
function safeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);

    if (!['http:', 'https:'].includes(url.protocol)) {
      return `[${url.protocol}]`;
    }

    return `${url.origin}${url.pathname}`;
  } catch {
    return '[Unknown URL]';
  }
}

function log(name, message) {
  console.log(
    `[${new Date().toISOString()}] [${name}] ${message}`
  );
}

// ==================== Cookie 加载 ====================

function loadCookies() {
  let cookies;

  if (process.env.MY_COOKIES) {
    console.log('从 MY_COOKIES 环境变量加载 Cookie');

    cookies = JSON.parse(process.env.MY_COOKIES);
  } else {
    console.log('从本地 cookies.json 加载 Cookie');

    cookies = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, 'cookies.json'),
        'utf-8'
      )
    );
  }

  return cookies.map(cookie => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || '/',
    httpOnly: cookie.httpOnly || false,
    secure: cookie.secure || false,
    expires: cookie.expirationDate
      ? Math.floor(cookie.expirationDate)
      : -1,
  }));
}

// ==================== 网络诊断日志 ====================

function setupNetworkLogging(page, name) {

  // HTTP 响应日志
  page.on('response', response => {
    const status = response.status();
    const headers = response.headers();
    const type = response.request().resourceType();

    if (
      type === 'document' ||
      type === 'xhr' ||
      type === 'fetch' ||
      status >= 400
    ) {
      log(
        name,
        `[HTTP] ${status} | ${type} | ` +
        safeUrl(response.url())
      );

      log(
        name,
        `[CF-Ray] ${headers['cf-ray'] || 'N/A'}`
      );

      log(
        name,
        `[CF-Mitigated] ${
          headers['cf-mitigated'] || 'N/A'
        }`
      );

      log(
        name,
        `[Content-Type] ${
          headers['content-type'] || 'N/A'
        }`
      );

      if (headers['retry-after']) {
        log(
          name,
          `[Retry-After] ${headers['retry-after']}`
        );
      }
    }
  });

  // 网络请求失败
  page.on('requestfailed', request => {
    log(
      name,
      `[REQUEST FAILED] ${safeUrl(request.url())} | ` +
      `${request.failure()?.errorText || 'Unknown'}`
    );
  });

  // JavaScript 执行异常
  page.on('pageerror', error => {
    log(name, `[PAGE ERROR] ${error.name}`);
  });

  // 浏览器控制台异常
  page.on('console', message => {
    if (message.type() === 'error') {
      log(name, '[BROWSER ERROR] 控制台出现错误');
    }
  });
}

// ==================== 页面抓取 ====================

async function fetchPage(page, url, name) {

  for (
    let attempt = 1;
    attempt <= MAX_RETRIES;
    attempt++
  ) {

    log(
      name,
      `开始第 ${attempt}/${MAX_RETRIES} 次抓取`
    );

    // 保留原始页面加载方式
    const response = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });

    const status = response?.status() || 0;
    const headers = response?.headers() || {};

    log(name, `主页面 HTTP 状态码：${status}`);

    log(
      name,
      `主页面 CF-Ray：${headers['cf-ray'] || 'N/A'}`
    );

    log(
      name,
      `主页面 CF-Mitigated：${
        headers['cf-mitigated'] || 'N/A'
      }`
    );

    log(
      name,
      `主页面 Retry-After：${
        headers['retry-after'] || 'N/A'
      }`
    );

    // 保留原始等待逻辑
    await page.waitForSelector('body');

    // ==========================================
    // 本次新增：等待30秒
    // 观察前端初始化和异步数据加载情况
    // ==========================================

    log(
      name,
      `等待 ${PAGE_WAIT_MS / 1000} 秒，观察异步数据加载`
    );

    await sleep(PAGE_WAIT_MS);

    log(name, '页面等待结束，开始获取 HTML');

    // ==========================================

    const html = await page.content();

    const title = await page.title();

    const bodyText = await page.evaluate(() => {
      return document.body?.innerText || '';
    });

    log(name, `页面标题：${title}`);

    log(
      name,
      `当前 URL：${safeUrl(page.url())}`
    );

    log(
      name,
      `HTML 大小：${Buffer.byteLength(html)} Bytes`
    );

    log(
      name,
      `正文长度：${bodyText.length} 字符`
    );

    const hasCloudflareScript =
      html.includes('/cdn-cgi/challenge-platform/') ||
      html.includes('cf-chl-');

    log(
      name,
      `Cloudflare 检测脚本：${
        hasCloudflareScript ? '存在' : '不存在'
      }`
    );

    const isCloudflareChallenge =
      headers['cf-mitigated'] === 'challenge' ||
      /Just a moment/i.test(title) ||
      /Attention Required/i.test(title) ||
      /Sorry, you have been blocked/i.test(bodyText);

    log(
      name,
      `Cloudflare 安全挑战：${
        isCloudflareChallenge ? '检测到' : '未检测到'
      }`
    );

    const isRateLimited =
      html.includes('45012') ||
      html.includes('请求速度过快');

    log(
      name,
      `FOFA 45012 限流：${
        isRateLimited ? '是' : '否'
      }`
    );

    // 保留原有 FOFA 限流重试逻辑
    if (isRateLimited) {

      if (attempt === MAX_RETRIES) {
        throw new Error(
          'FOFA 请求速度过快，已达到最大重试次数'
        );
      }

      const waitMs = randomInterval(
        RETRY_MIN_WAIT_MS,
        RETRY_MAX_WAIT_MS
      );

      log(
        name,
        `FOFA 限流，等待 ${
          Math.round(waitMs / 1000)
        } 秒后重试`
      );

      await sleep(waitMs);

      continue;
    }

    // 明确的 HTTP 错误或安全挑战
    // 不将错误页面当成正常查询结果
    if (status >= 400 || isCloudflareChallenge) {

      fs.writeFileSync(
        path.join(__dirname, `${name}-error.html`),
        html,
        'utf-8'
      );

      const error = new Error(
        isCloudflareChallenge
          ? 'Cloudflare 安全挑战'
          : `HTTP ${status}`
      );

      error.retryAfter = headers['retry-after'];
      error.cloudflareChallenge = isCloudflareChallenge;

      throw error;
    }

    return html;
  }
}

// ==================== 主程序 ====================

async function start() {

  const cookies = loadCookies();

  const browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  });

  try {

    console.log(
      '浏览器版本：',
      await browser.version()
    );

    for (let i = 0; i < urls.length; i++) {

      const { name, url } = urls[i];

      const page = await browser.newPage();

      let serverWaitMs = 0;
      let stopQueries = false;

      try {

        // 网络诊断日志
        setupNetworkLogging(page, name);

        // 保留原始 User-Agent
        await page.setUserAgent(
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/115.0.0.0 Safari/537.36'
        );

        const userAgent = await page.evaluate(
          () => navigator.userAgent
        );

        log(name, `页面 User-Agent：${userAgent}`);

        // 保留原始 Cookie 设置方式
        await page.setCookie(...cookies);

        log(
          name,
          `已加载 ${cookies.length} 个 Cookie`
        );

        const html = await fetchPage(
          page,
          url,
          name
        );

        // 保存测试结果，不覆盖原业务文件
        const outputPath = path.join(
          __dirname,
          `${name}-test.txt`
        );

        fs.writeFileSync(
          outputPath,
          html,
          'utf-8'
        );

        log(name, `HTML 已保存：${outputPath}`);

        log(
          name,
          '页面抓取完成，实际查询结果仍需确认'
        );

      } catch (error) {

        process.exitCode = 1;

        log(name, `抓取失败：${error.message}`);

        // 单独保存错误信息
        fs.writeFileSync(
          path.join(__dirname, `${name}-error.txt`),
          error.message,
          'utf-8'
        );

        // 遵循服务端 Retry-After
        if (error.retryAfter) {
          const value = error.retryAfter;

          serverWaitMs = /^\d+$/.test(value)
            ? Number(value) * 1000
            : Math.max(0, Date.parse(value) - Date.now());

          if (!Number.isFinite(serverWaitMs)) {
            serverWaitMs = 0;
          }
        }

        if (error.cloudflareChallenge) {
          stopQueries = true;
        }

      } finally {

        await page.close();

        log(name, '当前标签页已关闭');
      }

      if (stopQueries) {
        log(name, '检测到安全挑战，停止后续查询');
        break;
      }

      // 两次查询之间的等待
      if (i < urls.length - 1) {

        const waitMs = Math.max(
          randomInterval(
            MIN_INTERVAL_MS,
            MAX_INTERVAL_MS
          ),
          serverWaitMs
        );

        log(
          name,
          `等待 ${Math.round(waitMs / 1000)} 秒`
        );

        await sleep(waitMs);
      }
    }

  } finally {

    await browser.close();

    console.log('浏览器已关闭');
  }
}

start().catch(error => {
  console.error('程序执行失败：', error.message);
  process.exitCode = 1;
});

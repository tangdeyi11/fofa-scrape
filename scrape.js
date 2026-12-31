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

// FOFA 限流最大重试次数
const MAX_RETRIES = 3;

// 不同查询之间随机等待12～20秒
const MIN_INTERVAL_MS = 12000;
const MAX_INTERVAL_MS = 20000;

// FOFA 45012限流后随机等待30～60秒
const RETRY_MIN_WAIT_MS = 30000;
const RETRY_MAX_WAIT_MS = 60000;

// 【2026-12-31 故障修复】
// 原始代码在 DOMContentLoaded 完成后立即获取 HTML，
// 导致 FOFA 前端异步查询尚未完成，页面就被关闭。
//
// 实际测试结果：
// 1. 未增加等待时，HTML约368KB，正文仅118字符。
// 2. 核心搜索接口约5秒后返回。
// 3. 搜索统计接口约11～17秒后返回。
// 4. 其他统计接口最长约23秒后返回。
// 5. 增加30秒等待后，HTML约498KB，正文超过4000字符。
//
// 本次测试未发现明确的 Cloudflare 安全挑战或拦截。
// 因此增加30秒等待，让前端完成异步查询及页面渲染。
const PAGE_WAIT_MS = 30000;

// ==================== 工具函数 ====================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomInterval(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}

// URL脱敏，避免在GitHub Actions日志中输出查询参数
// Cloudflare检测路径也可能包含临时令牌，因此单独脱敏。
function safeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);

    if (!['http:', 'https:'].includes(url.protocol)) {
      return `[${url.protocol}]`;
    }

    if (url.pathname.startsWith('/cdn-cgi/challenge-platform/')) {
      return `${url.origin}/cdn-cgi/challenge-platform/[REDACTED]`;
    }

    return `${url.origin}${url.pathname}`;

  } catch {
    return '[Unknown URL]';
  }
}

// 带时间戳的日志输出
function log(name, message) {
  console.log(
    `[${new Date().toISOString()}] [${name}] ${message}`
  );
}

// ==================== Cookie加载 ====================

function loadCookies() {

  let cookies;

  // 优先使用GitHub Actions Secrets中的Cookie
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

// 【2026-12-31 故障排查改进】
// 原始代码没有记录HTTP状态码和异步请求情况，
// 无法区分以下问题：
// 1. Cloudflare安全挑战或访问限制。
// 2. FOFA服务器或网关异常。
// 3. FOFA业务层限流。
// 4. 前端异步查询尚未完成。
//
// 增加网络监听，方便以后通过GitHub Actions日志定位问题。

function setupNetworkLogging(page, name) {

  // 监听HTTP响应
  page.on('response', response => {

    const status = response.status();
    const headers = response.headers();
    const type = response.request().resourceType();

    // 只记录主页面、异步请求及HTTP错误，
    // 避免输出大量图片、CSS、JavaScript资源日志。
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

  // 监听网络请求失败
  page.on('requestfailed', request => {

    log(
      name,
      `[REQUEST FAILED] ${safeUrl(request.url())} | ` +
      `${request.failure()?.errorText || 'Unknown'}`
    );
  });

  // 监听页面JavaScript执行异常
  page.on('pageerror', error => {

    log(name, `[PAGE ERROR] ${error.name}`);
  });

  // 监听浏览器控制台错误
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

    // 【2026-12-31 故障排查改进】
    // 输出主页面HTTP状态及Cloudflare相关响应头，
    // 用于区分正常页面、网关故障及安全挑战。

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

    // 【2026-12-31 错误页面保护】
    // 如果主页面已经返回HTTP错误或明确的安全挑战，
    // 则没有必要继续等待30秒。
    // 直接终止本次抓取，避免将错误页面写入业务文件。

    if (
      status >= 400 ||
      headers['cf-mitigated'] === 'challenge'
    ) {

      const error = new Error(
        headers['cf-mitigated'] === 'challenge'
          ? 'Cloudflare 安全挑战'
          : `HTTP ${status}`
      );

      error.retryAfter = headers['retry-after'];

      error.cloudflareChallenge =
        headers['cf-mitigated'] === 'challenge';

      throw error;
    }

    // 等待页面body元素出现
    await page.waitForSelector('body');

    // ==================================================
    // 【2026-12-31 核心故障修复】
    //
    // 问题：
    // 原始代码只等待DOMContentLoaded和body元素出现，
    // 之后立即调用page.content()获取HTML。
    //
    // 但FOFA使用前端框架异步加载实际检索数据。
    // DOMContentLoaded完成不代表搜索结果加载完成。
    //
    // 测试发现：
    // 原始代码在DOM加载完成后约187毫秒就关闭页面，
    // 而FOFA核心搜索接口约5秒后才返回，
    // 部分统计接口最长约23秒后才返回。
    //
    // 解决方法：
    // 在获取HTML之前增加30秒等待，
    // 让FOFA完成异步请求及页面渲染。
    //
    // 注意：
    // 本次测试未发现明确的Cloudflare拦截证据，
    // Cloudflare检测脚本存在不等于访问被拦截。
    // ==================================================

    log(
      name,
      `等待 ${PAGE_WAIT_MS / 1000} 秒，加载异步数据`
    );

    await sleep(PAGE_WAIT_MS);

    log(name, '页面等待结束，开始获取 HTML');

    // 获取完成渲染后的页面HTML
    const html = await page.content();

    // ==================== 页面诊断 ====================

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

    // 【2026-12-31 Cloudflare检测改进】
    // Cloudflare检测脚本可能存在于正常网页中，
    // 不能仅凭检测脚本判断访问被拦截。

    const hasCloudflareScript =
      html.includes('/cdn-cgi/challenge-platform/') ||
      html.includes('cf-chl-');

    log(
      name,
      `Cloudflare 检测脚本：${
        hasCloudflareScript ? '存在' : '不存在'
      }`
    );

    // 根据响应头、页面标题及正文判断安全挑战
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

    // 检测到安全挑战时终止抓取
    if (isCloudflareChallenge) {

      const error = new Error('Cloudflare 安全挑战');

      error.cloudflareChallenge = true;
      error.retryAfter = headers['retry-after'];

      throw error;
    }

    // ==================== FOFA限流检测 ====================

    // 保留原始FOFA 45012限流检测逻辑
    const isRateLimited =
      html.includes('45012') ||
      html.includes('请求速度过快');

    log(
      name,
      `FOFA 45012 限流：${
        isRateLimited ? '是' : '否'
      }`
    );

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

    // 【2026-12-31 数据完整性保护】
    // 本次测试中，未完成渲染的页面正文只有118字符，
    // 增加等待后正文超过4000字符。
    //
    // 如果等待30秒后正文仍然过短，
    // 则可能存在前端初始化或异步查询失败。
    // 暂时使用200字符作为最低保护阈值，
    // 避免明显不完整的页面覆盖上一次正常数据。
    //
    // 注意：此阈值仅用于初步保护，
    // 不能代替实际搜索结果完整性验证。

    if (bodyText.trim().length < 200) {

      throw new Error(
        `页面正文过短（${bodyText.trim().length}字符），` +
        '可能未完成异步数据加载'
      );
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

        // 开启网络诊断日志
        setupNetworkLogging(page, name);

        // 【2026-12-31 测试记录】
        // 保留原始代码的User-Agent配置，
        // 避免在排查过程中同时改变多个变量。
        //
        // 第一次测试使用默认HeadlessChrome UA时返回502，
        // 后续恢复原始UA后返回200。
        // 但两次测试的Cloudflare节点也不同，
        // 因此不能确定502是由User-Agent引起的。

        await page.setUserAgent(
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/115.0.0.0 Safari/537.36'
        );

        const userAgent = await page.evaluate(
          () => navigator.userAgent
        );

        log(name, `页面 User-Agent：${userAgent}`);

        // 设置Cookie
        await page.setCookie(...cookies);

        log(
          name,
          `已加载 ${cookies.length} 个 Cookie`
        );

        // 执行页面抓取
        const html = await fetchPage(
          page,
          url,
          name
        );

        // ==============================================
        // 【2026-12-31 恢复正式业务文件输出】
        //
        // 之前的诊断测试代码为了保护原有数据，
        // 使用了iptv-test.txt和iptvdl-test.txt。
        //
        // 由于GitHub Actions原有工作流提交的是
        // iptv.txt和iptvdl.txt，
        // 导致测试成功后原业务文件没有更新。
        //
        // 现恢复原始输出文件名：
        // iptv.txt
        // iptvdl.txt
        //
        // 只有通过前面的页面检查后才覆盖业务文件。
        // ==============================================

        const outputPath = path.join(
          __dirname,
          `${name}.txt`
        );

        fs.writeFileSync(
          outputPath,
          html,
          'utf-8'
        );

        log(name, `HTML 已保存：${outputPath}`);

        log(name, '页面抓取完成，业务文件已更新');

      } catch (error) {

        process.exitCode = 1;

        log(name, `抓取失败：${error.message}`);

        // 【2026-12-31 业务数据保护】
        // 原始代码发生错误时可能将错误信息写入业务文件。
        // 这样会导致上一次正常抓取的数据被覆盖。
        //
        // 修改后，错误信息单独保存至：
        // iptv-error.txt
        // iptvdl-error.txt
        //
        // 保留上一次成功抓取的业务数据。

        fs.writeFileSync(
          path.join(__dirname, `${name}-error.txt`),
          error.message,
          'utf-8'
        );

        log(
          name,
          `本次抓取失败，保留原有 ${name}.txt 文件`
        );

        // 【2026-12-31 服务端等待时间处理】
        // 第一次测试出现HTTP 502，
        // 服务端返回Retry-After: 60。
        //
        // 原始查询间隔只有12～20秒，
        // 可能在服务端要求的等待时间结束前再次发起请求。
        //
        // 修改后遵循Retry-After，
        // 避免过早发起下一次查询。

        if (error.retryAfter) {

          const value = error.retryAfter;

          serverWaitMs = /^\d+$/.test(value)
            ? Number(value) * 1000
            : Math.max(
                0,
                Date.parse(value) - Date.now()
              );

          if (!Number.isFinite(serverWaitMs)) {

            serverWaitMs = 0;
          }
        }

        // 遇到明确的Cloudflare安全挑战时，
        // 停止本轮后续查询。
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

      // ==================== 查询间隔 ====================

      if (i < urls.length - 1) {

        // 在原始随机等待时间和服务端要求的
        // Retry-After等待时间之间取最大值。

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

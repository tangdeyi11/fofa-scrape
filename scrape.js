const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// ============ 查询地址配置 ============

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

// ============ 参数配置 ============

const MIN_INTERVAL_MS = 12000;
const MAX_INTERVAL_MS = 20000;

const MAX_RETRIES = 3;
const RETRY_MIN_WAIT_MS = 30000;
const RETRY_MAX_WAIT_MS = 60000;

const PAGE_TIMEOUT_MS = 60000;

// 页面加载后的采样时间点
const SNAPSHOT_TIMES = [0, 5000, 15000, 30000];

// 调试文件保存目录
const DEBUG_DIR = path.join(__dirname, 'debug');

fs.mkdirSync(DEBUG_DIR, { recursive: true });

// ============ 通用工具函数 ============

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomInterval(min, max) {
  return Math.floor(min + Math.random() * (max - min));
}

// URL 脱敏，避免在日志中泄露查询参数或凭据
function safeUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);

    if (!['http:', 'https:'].includes(url.protocol)) {
      return `[${url.protocol}]`;
    }

    return `${url.origin}${url.pathname}`;
  } catch {
    return '[无法解析的 URL]';
  }
}

// 日志同时输出到控制台和本地文件
function log(name, message) {
  const line =
    `[${new Date().toISOString()}] [${name}] ${message}`;

  console.log(line);

  fs.appendFileSync(
    path.join(DEBUG_DIR, `${name}.log`),
    line + '\n',
    'utf-8'
  );
}

// ============ Cookie 加载 ============

function loadCookies() {
  let raw;

  if (process.env.MY_COOKIES) {
    console.log('从 MY_COOKIES 环境变量加载 Cookie');
    raw = process.env.MY_COOKIES;
  } else {
    const filePath = path.join(__dirname, 'cookies.json');

    if (!fs.existsSync(filePath)) {
      throw new Error(
        '未找到 cookies.json，且未设置 MY_COOKIES'
      );
    }

    console.log('从本地 cookies.json 加载 Cookie');

    raw = fs.readFileSync(filePath, 'utf-8');
  }

  const originalCookies = JSON.parse(raw);

  if (!Array.isArray(originalCookies)) {
    throw new Error('Cookie 格式错误，必须为 JSON 数组');
  }

  return originalCookies.map(cookie => {
    const newCookie = {
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path || '/',
      httpOnly: cookie.httpOnly || false,
      secure: cookie.secure || false,
    };

    if (!cookie.session && cookie.expirationDate) {
      newCookie.expires = Math.floor(
        cookie.expirationDate
      );
    }

    return newCookie;
  });
}

// ============ FOFA 限流检测 ============

function isRateLimited(text) {
  return (
    text.includes('45012') ||
    text.includes('请求速度过快')
  );
}

// ============ Cloudflare 检测 ============

function isCloudflareBlocked(
  text,
  title,
  status,
  headers = {}
) {
  return (
    headers['cf-mitigated'] === 'challenge' ||
    /Just a moment/i.test(title) ||
    /Attention Required/i.test(title) ||
    /Sorry, you have been blocked/i.test(text) ||
    /Error\s*1020/i.test(text) ||
    /Error\s*1015/i.test(text) ||
    (
      status === 403 &&
      /Cloudflare/i.test(text)
    )
  );
}

// 仅检测 Cloudflare 脚本是否存在
// 注意：存在脚本不等于访问被拦截
function hasCloudflareScript(html) {
  return (
    html.includes('/cdn-cgi/challenge-platform/') ||
    html.includes('cf-chl-')
  );
}

// ============ 网络请求监听 ============

function setupNetworkLogging(page, name, state) {
  page.on('response', response => {
    const status = response.status();
    const headers = response.headers();
    const type = response.request().resourceType();
    const url = response.url();

    const isImportant =
      type === 'document' ||
      type === 'xhr' ||
      type === 'fetch' ||
      status >= 400;

    if (!isImportant) {
      return;
    }

    log(
      name,
      `[HTTP] ${status} | ${type} | ${safeUrl(url)}`
    );

    if (headers['cf-ray']) {
      log(name, `[CF-Ray] ${headers['cf-ray']}`);
    }

    if (headers['cf-mitigated']) {
      log(
        name,
        `[CF-Mitigated] ${headers['cf-mitigated']}`
      );
    }

    if (headers['content-type']) {
      log(
        name,
        `[Content-Type] ${headers['content-type']}`
      );
    }

    if (headers['retry-after']) {
      log(
        name,
        `[Retry-After] ${headers['retry-after']}`
      );
    }

    if (headers['cf-mitigated'] === 'challenge') {
      state.cloudflareChallenge = true;

      log(
        name,
        '检测到明确的 Cloudflare Challenge 响应'
      );
    }

    if (status === 403) {
      log(name, '警告：HTTP 403 Forbidden');
    }

    if (status === 429) {
      state.httpRateLimited = true;
      log(name, '警告：HTTP 429 Too Many Requests');
    }
  });

  // 监听网络请求失败
  page.on('requestfailed', request => {
    log(
      name,
      `[REQUEST FAILED] ${safeUrl(request.url())}` +
      ` | ${request.failure()?.errorText || 'Unknown'}`
    );
  });

  // 监听网页 JavaScript 异常
  page.on('pageerror', error => {
    log(name, `[PAGE ERROR] ${error.name}`);
  });

  // 监听浏览器控制台错误
  page.on('console', message => {
    if (message.type() === 'error') {
      log(name, '[BROWSER ERROR] 浏览器控制台出现错误');
    }
  });
}

// ============ 保存页面快照 ============

async function saveSnapshot(
  page,
  name,
  attempt,
  seconds
) {
  const html = await page.content();
  const title = await page.title();

  const bodyText = await page.evaluate(() => {
    return document.body?.innerText || '';
  });

  const prefix =
    `${name}-attempt${attempt}-${seconds}s`;

  const htmlPath = path.join(
    DEBUG_DIR,
    `${prefix}.html`
  );

  const textPath = path.join(
    DEBUG_DIR,
    `${prefix}.txt`
  );

  fs.writeFileSync(htmlPath, html, 'utf-8');
  fs.writeFileSync(textPath, bodyText, 'utf-8');

  log(name, `========== ${seconds} 秒页面快照 ==========`);

  log(name, `页面标题：${title}`);
  log(name, `当前 URL：${safeUrl(page.url())}`);

  log(
    name,
    `HTML 大小：${Buffer.byteLength(html)} Bytes`
  );

  log(
    name,
    `正文长度：${bodyText.length} 字符`
  );

  log(
    name,
    `Cloudflare 脚本：${
      hasCloudflareScript(html) ? '存在' : '不存在'
    }`
  );

  log(
    name,
    `FOFA 45012 限流：${
      isRateLimited(bodyText) ? '是' : '否'
    }`
  );

  log(name, `HTML 已保存：${htmlPath}`);

  return {
    html,
    title,
    bodyText,
  };
}

// ============ 单次查询测试 ============

async function fetchOnce(
  page,
  url,
  name,
  attempt,
  state
) {
  log(name, `开始第 ${attempt} 次查询`);

  state.cloudflareChallenge = false;
  state.httpRateLimited = false;

  // 首先等待初始 HTML 文档加载完成
  const response = await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: PAGE_TIMEOUT_MS,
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

  await page.waitForSelector('body', {
    timeout: PAGE_TIMEOUT_MS,
  });

  let snapshot;
  let previousTime = 0;

  // 分别保存 0、5、15、30 秒后的页面内容
  for (const currentTime of SNAPSHOT_TIMES) {
    const waitMs = currentTime - previousTime;

    if (waitMs > 0) {
      await sleep(waitMs);
    }

    previousTime = currentTime;

    snapshot = await saveSnapshot(
      page,
      name,
      attempt,
      currentTime / 1000
    );

    // 明确的 Cloudflare 拦截或安全挑战
    if (
      state.cloudflareChallenge ||
      isCloudflareBlocked(
        snapshot.bodyText,
        snapshot.title,
        status,
        headers
      )
    ) {
      const error = new Error(
        '检测到 Cloudflare 安全挑战或访问拦截'
      );

      error.code = 'CLOUDFLARE_BLOCKED';

      throw error;
    }

    // HTTP 层面的请求限流
    if (status === 429 || state.httpRateLimited) {
      const error = new Error(
        '检测到 HTTP 429 请求限流'
      );

      error.code = 'HTTP_RATE_LIMITED';

      throw error;
    }

    // FOFA 业务层限流
    if (isRateLimited(snapshot.bodyText)) {
      const error = new Error(
        'FOFA 45012 请求速度过快'
      );

      error.code = 'FOFA_RATE_LIMITED';

      throw error;
    }

    // 其他主页面 HTTP 错误
    if (status >= 400) {
      throw new Error(`主页面 HTTP 错误：${status}`);
    }
  }

  // 保存最终页面截图
  await page.screenshot({
    path: path.join(
      DEBUG_DIR,
      `${name}-final.png`
    ),
    fullPage: true,
  });

  return snapshot.html;
}

// ============ FOFA 限流重试 ============

async function fetchWithRetry(
  page,
  url,
  name,
  state
) {
  for (
    let attempt = 1;
    attempt <= MAX_RETRIES;
    attempt++
  ) {
    try {
      return await fetchOnce(
        page,
        url,
        name,
        attempt,
        state
      );
    } catch (error) {
      log(name, `查询异常：${error.message}`);

      // 只有 FOFA 45012 才执行原有的重试逻辑
      if (
        error.code !== 'FOFA_RATE_LIMITED' ||
        attempt === MAX_RETRIES
      ) {
        throw error;
      }

      const waitMs = randomInterval(
        RETRY_MIN_WAIT_MS,
        RETRY_MAX_WAIT_MS
      );

      log(
        name,
        `等待 ${Math.round(waitMs / 1000)} 秒后重试`
      );

      await sleep(waitMs);
    }
  }
}

// ============ 主函数 ============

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
    console.log('浏览器版本：', await browser.version());

    console.log(
      '默认 User-Agent：',
      await browser.userAgent()
    );

    for (let i = 0; i < urls.length; i++) {
      const { name, url } = urls[i];

      // 清空本次任务的旧日志
      fs.writeFileSync(
        path.join(DEBUG_DIR, `${name}.log`),
        '',
        'utf-8'
      );

      const page = await browser.newPage();

      const state = {
        cloudflareChallenge: false,
        httpRateLimited: false,
      };

      try {
        setupNetworkLogging(page, name, state);

        await page.setViewport({
          width: 1920,
          height: 1080,
        });

        // 使用 Puppeteer 自身的默认 User-Agent
        // 不再固定为旧版 Chrome 115

        await page.setCookie(...cookies);

        log(name, `已加载 ${cookies.length} 个 Cookie`);

        const html = await fetchWithRetry(
          page,
          url,
          name,
          state
        );

        // 测试阶段不覆盖原有业务文件
        const outputPath = path.join(
          DEBUG_DIR,
          `${name}-test.html`
        );

        fs.writeFileSync(
          outputPath,
          html,
          'utf-8'
        );

        log(name, `诊断采样完成：${outputPath}`);

        log(
          name,
          '未检测到明确拦截，但仍需确认实际查询结果'
        );
      } catch (error) {
        process.exitCode = 1;

        log(name, `抓取异常：${error.message}`);

        try {
          const html = await page.content();

          fs.writeFileSync(
            path.join(
              DEBUG_DIR,
              `${name}-error.html`
            ),
            html,
            'utf-8'
          );

          await page.screenshot({
            path: path.join(
              DEBUG_DIR,
              `${name}-error.png`
            ),
            fullPage: true,
          });
        } catch (debugError) {
          log(
            name,
            `保存异常页面失败：${debugError.name}`
          );
        }
      } finally {
        await page.close();
        log(name, '当前标签页已关闭');
      }

      // 最后一个任务执行完成后无需等待
      if (i < urls.length - 1) {
        const waitMs = randomInterval(
          MIN_INTERVAL_MS,
          MAX_INTERVAL_MS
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

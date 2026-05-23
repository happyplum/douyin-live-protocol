const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('path');
const https = require('https');
const fs = require('fs');
const zlib = require('zlib');
const { URL } = require('url');

function pickHeader(headers, ...names) {
  for (const name of names) {
    if (headers[name] != null) return headers[name];
  }
  return undefined;
}

function decodeResponseBody(encoding, raw, done) {
  const finishRaw = () => done(raw.toString('utf8'));

  if (encoding.includes('br')) {
    zlib.brotliDecompress(raw, (err, decoded) => done(err ? raw.toString('utf8') : decoded.toString('utf8')));
    return;
  }

  if (encoding.includes('gzip')) {
    zlib.gunzip(raw, (err, decoded) => done(err ? raw.toString('utf8') : decoded.toString('utf8')));
    return;
  }

  if (encoding.includes('deflate')) {
    zlib.inflate(raw, (err, decoded) => done(err ? raw.toString('utf8') : decoded.toString('utf8')));
    return;
  }

  if (encoding.includes('zstd')) {
    if (typeof zlib.zstdDecompress === 'function') {
      zlib.zstdDecompress(raw, (err, decoded) => done(err ? raw.toString('utf8') : decoded.toString('utf8')));
      return;
    }

    console.warn('[send-signed-request] 当前 Node/Electron 不支持 zstd 解压，回退原始文本');
    finishRaw();
    return;
  }

  finishRaw();
}

// ========== 配置 ==========
const WEBCAST_MATE_BASE = path.join(process.env.ProgramFilesX86 || 'C:\\Program Files (x86)', 'webcast_mate');
const USER_DATA_DIR = path.join(process.env.APPDATA || '', 'webcast_mate');
const APP_STORE_PATH = path.join(USER_DATA_DIR, 'WBStore', 'appStore.json');
const BD_TICKET_DATA_DIR = USER_DATA_DIR;

function findWebcastMateDir() {
  try {
    const entries = fs.readdirSync(WEBCAST_MATE_BASE, { withFileTypes: true });
    const versionNames = entries
      .filter(d => d.isDirectory() && /^\d+(\.\d+)+$/.test(d.name))
      .map(d => {
        const parts = d.name.split('.').map(Number);
        return { name: d.name, parts, mtime: fs.statSync(path.join(WEBCAST_MATE_BASE, d.name)).mtime };
      });

    // 按版本号降序，版本号相同按修改时间降序
    versionNames.sort((a, b) => {
      for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
        const va = a.parts[i] || 0;
        const vb = b.parts[i] || 0;
        if (va !== vb) return vb - va;
      }
      return b.mtime - a.mtime;
    });

    if (versionNames.length > 0) {
      return path.join(WEBCAST_MATE_BASE, versionNames[0].name, 'resources', 'app', 'app.content');
    }
  } catch {}
  return null;
}

const WEBCAST_MATE_DIR = findWebcastMateDir();
const BDTICKET_MODULE_PATH = WEBCAST_MATE_DIR
  ? path.join(WEBCAST_MATE_DIR, 'node_modules', '@byted', 'bdticket-pc')
  : null;

// bdms SDK 配置
const BDMS_VERSION = '1.0.1.20';
const BDMS_CDN_URLS = [
  `https://lf-c-flwb.bytetos.com/obj/rc-client-security/web/stable/${BDMS_VERSION}/bdms.js`,
  `https://lf-headquarters-speed.yhgfb-cn-static.com/obj/rc-client-security/web/stable/${BDMS_VERSION}/bdms.js`,
];

// ========== 加载 bdticket ==========
let bdticket = null;
let isInitialized = false;
let mainWindow = null;

try {
  if (BDTICKET_MODULE_PATH) {
    bdticket = require(BDTICKET_MODULE_PATH);
    console.log('[bdticket] 模块加载成功');
  } else {
    console.error('[bdticket] 未找到目标程序安装目录');
  }
} catch (err) {
  console.error('[bdticket] 模块加载失败:', err.message);
}

// ========== webRequest 拦截：捕获 a_bogus ==========
// 用于捕获渲染进程发往 webcast 的请求（bdms SDK 已注入 a_bogus）
let signRequestId = 0;
const pendingSignRequests = new Map();

function setupWebRequestInterceptor() {
  const ses = session.defaultSession;

  // 拦截发往 webcast 相关域名的请求，捕获 a_bogus
  ses.webRequest.onBeforeSendHeaders(
    { urls: ['https://*/webcast/*', 'https://*/passport/*'] },
    (details, callback) => {
      const url = details.url;
      console.log('[webRequest] 拦截请求:', url.substring(0, 120));

      // 检查是否包含 a_bogus
      let capturedSign = false;
      try {
        const parsed = new URL(url);
        const aBogus = parsed.searchParams.get('a_bogus');
        if (aBogus && pendingSignRequests.size > 0) {
          console.log('[webRequest] ✅ 捕获到 a_bogus:', aBogus.substring(0, 40) + '...');

          // 收集所有签名参数
          const signedParams = {};
          parsed.searchParams.forEach((v, k) => {
            signedParams[k] = v;
          });

          // 收集请求头
          const signedHeaders = { ...details.requestHeaders };

          const result = {
            a_bogus: aBogus,
            signedUrl: url,
            signedParams,
            signedHeaders,
          };

          // 取最早的一个等待中的请求来 resolve
          const [firstId, firstResolve] = pendingSignRequests.entries().next().value;
          firstResolve(result);
          pendingSignRequests.delete(firstId);
          capturedSign = true;
        }
      } catch (e) {
        console.error('[webRequest] URL 解析失败:', e.message);
      }

      // 签名捕获阶段：阻止请求真正发送到服务器
      if (capturedSign) {
        console.log('[webRequest] 签名捕获完成，阻止请求发送');
        callback({ cancel: true });
        return;
      }

      // 如果有 bdticket 初始化，注入 guard headers
      if (bdticket && isInitialized) {
        try {
          const parsed = new URL(url);
          const host = parsed.host;
          const pathname = parsed.pathname;

          // 从 Cookie 提取 sessionid
          const cookieStr = details.requestHeaders['Cookie'] || details.requestHeaders['cookie'] || '';
          const cookieObj = parseCookies(cookieStr);
          const sessionid = cookieObj['sessionid'] || '';
          const sessionid_ss = cookieObj['sessionid_ss'] || '';

          if (sessionid) {
            const guardResult = bdticket.handleRequest(host, pathname, details.requestHeaders, sessionid, sessionid_ss);
            if (guardResult.headers) {
              for (const [key, value] of Object.entries(guardResult.headers)) {
                details.requestHeaders[key] = String(value);
              }
            }
          }
        } catch (e) {
          console.error('[webRequest] bdticket guard 失败:', e.message);
        }
      }

      callback({ requestHeaders: details.requestHeaders });
    }
  );
}

// ========== 工具函数 ==========
function loadAppStore() {
  try {
    const raw = fs.readFileSync(APP_STORE_PATH, 'utf8');
    const store = JSON.parse(raw);
    const appInfo = store?.appStore?.appInfo || {};
    return appInfo;
  } catch (e) {
    console.warn('[appStore] 读取失败:', e.message);
    return {};
  }
}

function parseCookies(cookieStr) {
  const obj = {};
  if (!cookieStr) return obj;
  cookieStr.split(';').forEach(pair => {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const key = pair.substring(0, idx).trim();
      const val = pair.substring(idx + 1).trim();
      obj[key] = val;
    }
  });
  return obj;
}

function sanitizeFetchHeaders(headers = {}) {
  const blocked = new Set([
    'host',
    'content-length',
    'cookie',
    'connection',
    'accept-encoding',
    'accept-language',
    'user-agent',
    'origin',
    'referer',
  ]);
  return Object.fromEntries(
    Object.entries(headers).filter(([key, value]) => {
      if (value == null) return false;
      const lowerKey = String(key).toLowerCase();
      if (blocked.has(lowerKey)) return false;
      if (lowerKey.startsWith('sec-fetch-')) return false;
      if (lowerKey.startsWith('sec-ch-')) return false;
      return true;
    })
  );
}

async function syncCookiesToSession(targetUrl, cookieStr) {
  if (!cookieStr) return;

  const cookieMap = parseCookies(cookieStr);
  const url = new URL(targetUrl);
  const cookieUrl = `${url.protocol}//${url.hostname}`;
  const secure = url.protocol === 'https:';

  for (const [name, value] of Object.entries(cookieMap)) {
    try {
      await session.defaultSession.cookies.remove(cookieUrl, name);
    } catch {
      // ignore missing cookies
    }

    await session.defaultSession.cookies.set({
      url: cookieUrl,
      name,
      value,
      path: '/',
      secure,
    });
  }
}

function httpsPost(hostname, port, urlPath, bodyStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname,
      port: port || 443,
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(bodyStr),
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        resolve({ statusCode: res.statusCode, body: data, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.write(bodyStr);
    req.end();
  });
}

// ========== 初始化 bdticket ==========
function initBdTicket() {
  if (!bdticket) {
    console.error('[bdticket] 模块未加载，跳过初始化');
    return;
  }

  bdticket.init();
  console.log('[bdticket] init() 完成');

  bdticket.on('pc_request_cert', (innerData, callback) => {
    console.log('[pc_request_cert] 收到证书请求, innerData:', JSON.stringify(innerData));
    const appInfo = loadAppStore();
    const os = require('os');

    const params = new URLSearchParams();

    if (innerData && typeof innerData === 'object') {
      Object.keys(innerData).forEach(key => {
        params.append(key, innerData[key]);
      });
    } else {
      params.append('server_data', '1');
    }

    const commonParams = {
      aid: 2079,
      is_from_ttaccountsdk: 1,
      ac: 'wifi',
      app_name: '直播伴侣',
      version_code: '560',
      device_platform: 'windows',
      resolution: '1920*1080',
      os_version: os.release(),
      os_username: os.userInfo().username,
      os_arch: process.arch === 'x64' ? 'x64' : 'ia32',
      webcast_sdk_version: 1520,
      language: 'zh',
      software_arch: process.arch,
      device_id: appInfo.DEVICE_ID || '',
      iid: appInfo.INSTALL_ID || '',
    };

    Object.entries(commonParams).forEach(([k, v]) => {
      params.append(k, String(v));
    });

    const bodyStr = params.toString();

    httpsPost('streamingtool.douyin.com', 443, '/passport/ticket_guard/get_client_cert/', bodyStr, {
      'User-Agent': 'TTNetwork PC',
    })
      .then(({ statusCode, body, headers }) => {
        console.log('[pc_request_cert] 响应状态:', statusCode);
        try {
          const parsed = JSON.parse(body);
          const logid = headers?.['x-tt-logid'] || '';
          callback(parsed, logid, { httpStatusCode: 0, message: '' });
        } catch (e) {
          callback({}, '', { httpStatusCode: statusCode, message: e.message });
        }
      })
      .catch(err => {
        callback({}, '', { httpStatusCode: -1, message: err.message });
      });
  });

  const config = {
    session_guard_config: {
      enable: true,
      ree_path: [
        '/webcast/user/relation/update/',
        '/webcast/props/consume/',
        '/webcast/room/enter/',
        '/webcast/gift/send/',
        '/aweme/v1/assets/redpacket/send/',
        '/webcast/wallet_diamond_api/refresh_caijing_aggregate_qr_code/',
        '/webcast/room/chat/',
        '/webcast/room/create/',
        '/passport/token/beat/web/',
        '/webcast/room/like/',
        '/effect/api/v3/effect/favorite',
        '/web/api/media/user/info/',
        '/web/api/media/aweme/create_v2/',
        '/passport/account/info/v2/',
        '/passport/token/change/',
        '/webcast/room/get_latest_room/',
        '/passport/transfer/get_token/',
      ],
      ree_path_prefix: ['/magic/api/v3/'],
      ree_exclude_path: [],
      ree_exclude_path_prefix: [],
      ree_enable_symmetric: true,
      config_version: '20260303.1',
    },
    enable_full_path_track: true,
  };
  bdticket.refreshSettings(config);
  console.log('[bdticket] refreshSettings() 完成');

  try {
    bdticket.startBDTicket(BD_TICKET_DATA_DIR);
    console.log('[bdticket] startBDTicket() 完成, 数据目录:', BD_TICKET_DATA_DIR);
  } catch (e) {
    console.error('[bdticket] startBDTicket() 失败:', e.message);
  }

  isInitialized = true;
  console.log('[bdticket] 初始化完成');
}

// ========== 创建窗口 ==========
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 900,
    title: '房间创建流程发起',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);

  mainWindow.loadFile(path.join(__dirname, 'public', 'index.html'));
}

// ========== IPC 处理器 ==========

// 获取状态
ipcMain.handle('get-status', () => {
  const appInfo = loadAppStore();
  return {
    initialized: isInitialized,
    moduleLoaded: !!bdticket,
    dataDir: BD_TICKET_DATA_DIR,
    bdmsVersion: BDMS_VERSION,
    bdmsCdnUrls: BDMS_CDN_URLS,
    appStore: {
      DEVICE_ID: appInfo.DEVICE_ID || '',
      INSTALL_ID: appInfo.INSTALL_ID || '',
      APP_ID: appInfo.APP_ID || 2079,
      APP_VERSION: appInfo.APP_VERSION || '',
      LIVE_ID: appInfo.LIVE_ID || '',
    },
  };
});

// 获取 bdms CDN URL
ipcMain.handle('get-bdms-url', () => {
  return { urls: BDMS_CDN_URLS, version: BDMS_VERSION };
});

// 通过 bdms SDK 签名请求
// 渲染进程发 fetch → bdms 拦截添加 a_bogus → 主进程 webRequest 捕获
ipcMain.handle('bdms-sign', async (event, data) => {
  const { url, cookies, method = 'GET', body = null, contentType = '' } = data;

  if (!url) {
    return { success: false, error: '缺少 URL' };
  }

  // 设置超时
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('bdms 签名超时 (15秒)')), 15000);
  });

  try {
    // 设置等待捕获
    const id = ++signRequestId;
    const signPromise = new Promise((resolve) => {
      pendingSignRequests.set(id, resolve);
    });

    // 通知渲染进程发起 fetch（bdms SDK 会拦截并添加 a_bogus）
    mainWindow.webContents.send('trigger-fetch', {
      url,
      cookies,
      method,
      body,
      contentType,
    });

    // 等待 webRequest 捕获到带 a_bogus 的请求
    const result = await Promise.race([signPromise, timeout]);

    clearTimeout(timeoutId);
    return { success: true, ...result };
  } catch (err) {
    clearTimeout(timeoutId);
    pendingSignRequests.delete(id);
    return { success: false, error: err.message };
  }
});

// 签名请求（bdticket 方式，保留兼容）
ipcMain.handle('sign-request', async (event, data) => {
  if (!isInitialized) {
    return { success: false, error: 'bdticket 未初始化' };
  }

  const { url, cookies, method = 'GET', extraHeaders = {} } = data;

  try {
    const parsed = new URL(url);
    const host = parsed.host;
    const pathname = parsed.pathname;

    const cookieObj = parseCookies(cookies);
    const sessionid = cookieObj['sessionid'] || '';
    const sessionid_ss = cookieObj['sessionid_ss'] || '';

    const requestHeaders = {
      ...extraHeaders,
      'Host': String(pickHeader(extraHeaders, 'Host', 'host') || host),
      'Connection': String(pickHeader(extraHeaders, 'Connection', 'connection') || 'keep-alive'),
      'Accept': String(pickHeader(extraHeaders, 'Accept', 'accept') || 'application/json, text/plain, */*'),
      'User-Agent': String(pickHeader(extraHeaders, 'User-Agent', 'user-agent') || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) webcast_mate/12.1.5 Chrome/136.0.7103.59 Electron/36.4.0-rs.18.release.webcast.53 TTElectron/36.4.0-rs.18.release.webcast.53 Safari/537.36'),
      'Content-Type': String(pickHeader(extraHeaders, 'Content-Type', 'content-type') || (method === 'POST' ? 'application/x-www-form-urlencoded; charset=UTF-8' : 'text/plain')),
      'Origin': String(pickHeader(extraHeaders, 'Origin', 'origin') || 'https://live.douyin.com'),
      'Sec-Fetch-Site': String(pickHeader(extraHeaders, 'Sec-Fetch-Site', 'sec-fetch-site') || 'cross-site'),
      'Sec-Fetch-Mode': String(pickHeader(extraHeaders, 'Sec-Fetch-Mode', 'sec-fetch-mode') || 'cors'),
      'Sec-Fetch-Dest': String(pickHeader(extraHeaders, 'Sec-Fetch-Dest', 'sec-fetch-dest') || 'empty'),
      'Referer': String(pickHeader(extraHeaders, 'Referer', 'referer') || 'https://live.douyin.com/'),
      'Accept-Encoding': String(pickHeader(extraHeaders, 'Accept-Encoding', 'accept-encoding') || 'gzip, deflate, br, zstd'),
      'Accept-Language': String(pickHeader(extraHeaders, 'Accept-Language', 'accept-language') || 'zh-CN'),
      'Cookie': cookies,
    };

    const startTime = Date.now();
    const result = bdticket.handleRequest(host, pathname, requestHeaders, sessionid, sessionid_ss);
    const elapsed = Date.now() - startTime;

    return {
      success: true,
      headers: result.headers || {},
      requestHeaders,
      associated: result.associated || {},
      elapsed,
    };
  } catch (err) {
    return { success: false, error: err.message, stack: err.stack };
  }
});

// 发送已签名的请求
ipcMain.handle('send-signed-request', async (event, data) => {
  const { url, method = 'GET', headers = {}, body = null } = data;
  console.log('[send-signed-request]', method, url);

  try {
    const cookieHeader = pickHeader(headers, 'Cookie', 'cookie') || '';
    await syncCookiesToSession(url, cookieHeader);

    const response = await session.defaultSession.fetch(url, {
      method,
      headers: sanitizeFetchHeaders(headers),
      body: body ?? undefined,
      credentials: 'include',
    });

    const responseHeaders = Object.fromEntries(response.headers.entries());
    const responseBody = await response.text();

    return {
      statusCode: response.status,
      statusMessage: response.statusText,
      headers: responseHeaders,
      body: responseBody,
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ========== bdms-test 自动测试模式 ==========
function runBdmsTest() {
  console.log('\n========== bdms SDK 自动测试 ==========');

  const testWindow = new BrowserWindow({
    width: 800,
    height: 600,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  testWindow.webContents.openDevTools({ mode: 'detach' });
  testWindow.loadFile(path.join(__dirname, 'public', 'index.html'));

  // 等页面加载完成后注入测试
  testWindow.webContents.on('did-finish-load', () => {
    console.log('[bdms-test] 页面加载完成，5秒后开始测试...');

    setTimeout(async () => {
      console.log('[bdms-test] 步骤1: 加载 bdms.js from CDN...');

      // 注入 bdms.js 加载和初始化脚本
      const testScript = `
        (async function() {
          const log = (msg) => { console.log('[bdms-test-renderer] ' + msg); };

          // 1. 加载 bdms.js
          const cdnUrls = ${JSON.stringify(BDMS_CDN_URLS)};
          let loaded = false;
          for (const url of cdnUrls) {
            try {
              await new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = url;
                s.onload = resolve;
                s.onerror = reject;
                document.head.appendChild(s);
              });
              loaded = true;
              break;
            } catch(e) {
              log('CDN 失败: ' + url);
            }
          }

          if (!loaded) {
            log('所有 CDN 加载失败!');
            return;
          }

          // 2. 检查 SDK 状态

          // 3. 初始化 SDK
          if (typeof window._SdkGlueInit === 'function') {
            try {
              window._SdkGlueInit({
                self: { aid: 2079, pageId: 40236 },
                bdms: {
                  paths: { include: ['/webcast/*'] },
                  ddrt: 3,
                  aid: 2079,
                  pageId: 40236,
                }
              });
            } catch(e) {
              log('_SdkGlueInit 错误: ' + e.message);
            }
          } else if (typeof window.bdms !== 'undefined') {
            try {
              window.bdms.init({
                aid: 2079,
                paths: { include: ['/webcast/*'] },
                ddrt: 3,
                pageId: 40236,
              });
            } catch(e) {
              log('bdms.init 错误: ' + e.message);
            }
          } else {
            log('SDK 未定义 _SdkGlueInit 或 bdms!');
          }

          // 4. 等待 SDK 初始化完成
          log('等待 SDK 初始化...');
          await new Promise(r => setTimeout(r, 3000));

          // 5. 检查 fetch/XHR 是否被 hook
          log('fetch.toString(): ' + fetch.toString().substring(0, 100));
          log('XMLHttpRequest.prototype.open.toString(): ' + XMLHttpRequest.prototype.open.toString().substring(0, 100));

          // 6. 发送测试请求
          const testUrl = 'https://webcast-normal.amemv.com/webcast/room/create/?ac=wifi&app_name=webcast_mate&version_code=560&device_platform=windows&aid=2079&live_id=1&channel=online&device_id=YOUR_DEVICE_ID&iid=YOUR_INSTALL_ID&msToken=';
          log('发送测试 fetch: ' + testUrl.substring(0, 80) + '...');

          try {
            const resp = await fetch(testUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: 'multi_resolution=true&title=test',
            });
            log('fetch 响应: ' + resp.status);
            const text = await resp.text();
            log('响应体 (前200): ' + text.substring(0, 200));
          } catch(e) {
            log('fetch 错误: ' + e.message);
          }
        })();
      `;

      try {
        await testWindow.webContents.executeJavaScript(testScript);
        console.log('[bdms-test] 渲染进程脚本执行完成');
      } catch (e) {
        console.error('[bdms-test] 渲染进程脚本执行失败:', e.message);
      }
    }, 5000);
  });

  // 30秒后退出
  setTimeout(() => {
    console.log('[bdms-test] 测试超时，退出');
    app.quit();
  }, 45000);
}

// ========== 应用生命周期 ==========
const isBdmsTest = process.argv.includes('--bdms-test');

app.whenReady().then(() => {
  setupWebRequestInterceptor();
  initBdTicket();

  if (isBdmsTest) {
    runBdmsTest();
  } else {
    createWindow();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', () => {
  console.log('[app] 正在退出...');
});

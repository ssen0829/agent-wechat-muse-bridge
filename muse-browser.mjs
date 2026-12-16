import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const DEFAULT_INPUT_SELECTOR = 'textarea, [contenteditable="true"], [role="textbox"]';
const DEFAULT_SEND_SELECTOR = 'button[aria-label*="send" i], button[data-testid*="send" i], button[aria-label*="发送"], button[title*="发送"], button[title*="send" i], button[type="submit"]';
const DEFAULT_STOP_SELECTOR = 'button[aria-label*="stop" i], button[title*="stop" i], button[data-testid*="stop" i]';

const fixedTexts = new Set(['通话', '主聊天', '旁聊', '消息', '发送', '停止', 'Call', 'Main chat', 'Side chat', 'Message', 'Messages', 'Send', 'Stop', 'Connected', '已连接', '弟弟', '特靠谱']);

export function extractReply(beforeTexts, currentTexts, question) {
  const normalize = text => text.replace(/\s+/g, ' ').trim();
  const before = new Set(beforeTexts.map(normalize));
  const prompt = normalize(question);
  function promptMatches(texts) {
    const blocks = texts.map(normalize).filter(Boolean);
    const ends = [];
    for (let start = 0; start < blocks.length; start++) {
      let text = blocks[start];
      for (let end = start; prompt.startsWith(text); end++) {
        if (text === prompt) {
          ends.push(end);
          break;
        }
        if (end + 1 >= blocks.length) break;
        text += ' ' + blocks[end + 1];
      }
    }
    return { blocks, ends };
  }
  const prior = promptMatches(beforeTexts);
  const current = promptMatches(currentTexts);
  if (!prompt || current.ends.length <= prior.ends.length) return '';
  const reply = current.blocks.slice(current.ends.at(-1) + 1)
    .filter(text => !fixedTexts.has(text) && !before.has(text)).join('\n');
  return /【群聊最近记录】|【当前向你提问】|(?:用户|助手)消息\s*[:：]/u.test(reply) ? '' : reply;
}

function checkedUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('MUSE_SESSION_URL 必须是 muse.ai 会话页面的完整 URL');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'muse.ai' || url.username || url.password) {
    throw new Error('MUSE_SESSION_URL 必须指向 https://muse.ai');
  }
  return url.href;
}

function visibleSelector(selector) {
  return selector.split(',').map(item => item.trim()).filter(Boolean).map(item => ':is(' + item + '):visible').join(',');
}

async function firstVisible(locator) {
  const count = await locator.count();
  for (let index = count - 1; index >= 0; index--) {
    const item = locator.nth(index);
    if (await item.isVisible().catch(() => false) && await item.isEnabled().catch(() => false)) return item;
  }
}

async function hasVisible(locator) {
  const count = await locator.count();
  for (let index = 0; index < count; index++) {
    if (await locator.nth(index).isVisible().catch(() => false)) return true;
  }
  return false;
}

export async function openMuseContext({ userDataDir, headless, timeoutMs }) {
  const profilePath = resolve(userDataDir);
  await mkdir(profilePath, { recursive: true });
  return chromium.launchPersistentContext(profilePath, {
    headless,
    timeout: Math.min(timeoutMs, 30000),
    viewport: { width: 1440, height: 1000 },
  });
}

export async function openMuseBrowser({ sessionUrl, headless, userDataDir, timeoutMs, signal, context: sharedContext }) {
  let targetUrl = checkedUrl(sessionUrl);
  const ownsContext = !sharedContext;
  const context = sharedContext ?? await openMuseContext({ userDataDir, headless, timeoutMs });
  const page = ownsContext && context.pages()[0] ? context.pages()[0] : await context.newPage();
  page.setDefaultTimeout(Math.min(timeoutMs, 15000));

  const closeOnAbort = () => { void (ownsContext ? context.close() : page.close()).catch(() => {}); };
  try {
    signal.addEventListener('abort', closeOnAbort, { once: true });
    signal.throwIfAborted();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 45000) });
    const inputSelector = process.env.MUSE_INPUT_SELECTOR?.trim() || DEFAULT_INPUT_SELECTOR;
    const sendSelector = process.env.MUSE_SEND_SELECTOR?.trim() || DEFAULT_SEND_SELECTOR;
    const stopSelector = process.env.MUSE_STOP_SELECTOR?.trim() || DEFAULT_STOP_SELECTOR;
    const idleMs = Number(process.env.MUSE_IDLE_MS ?? 800);
    if (!Number.isSafeInteger(idleMs) || idleMs < 100 || idleMs > 15000) {
      throw new Error('MUSE_IDLE_MS 必须是 100 至 15000 的整数');
    }

    const isTarget = () => page.url() === targetUrl;
    const inputLocator = page.locator(visibleSelector(inputSelector));
    const stopLocator = page.locator(visibleSelector(stopSelector));
    const loadingLocator = page.locator(
      'main [role="progressbar"], [role="main"] [role="progressbar"], [data-testid*="generating" i], [data-testid*="typing-indicator" i]',
    );
    const sendLocator = page.locator(visibleSelector(sendSelector));
    if (!headless) console.log('请在打开的 Chromium 窗口登录并打开配置中的 Muse 专用会话。');
    const loginDeadline = Date.now() + (headless ? timeoutMs : 600000);
    while (!isTarget() || !(await firstVisible(inputLocator))) {
      signal.throwIfAborted();
      if (page.isClosed() || Date.now() >= loginDeadline) {
        throw new Error('Muse 会话未就绪，请检查登录状态、会话完整 URL 和 MUSE_INPUT_SELECTOR');
      }
      await delay(500, undefined, { signal });
    }

    async function readConversation(input) {
      return input.evaluate(composer => {
        const main = composer.closest('main, [role="main"]')
          ?? document.querySelector('main, [role="main"]') ?? document.body;
        const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
        const blocks = new Map();
        const excluded = 'aside, nav, header, footer, form, button, [contenteditable], [role="textbox"], [role="navigation"], [role="complementary"], [aria-hidden="true"], [hidden], script, style';
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const element = node.parentElement;
          if (!node.textContent.trim() || element.closest(excluded)) continue;
          if (getComputedStyle(element).visibility !== 'visible') continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          if (!range.getClientRects().length) continue;
          let block = element;
          while (block !== main && getComputedStyle(block).display.startsWith('inline')) {
            block = block.parentElement;
          }
          blocks.set(block, (blocks.get(block) ?? '') + node.textContent);
        }
        return Array.from(blocks.values());
      }, undefined, { timeout: Math.min(timeoutMs, 3000) });
    }

    async function waitForReply(input, beforeTexts, question, signal, expires) {
      let lastReply = '';
      let lastChangeAt = Date.now();
      let waitingAsync = false;
      let asyncBaseReply = '';
      const asyncHint = /正在.*(?:做|生成|整理|制作|处理|画)|做好就发|做完就发|生成中|稍等一[下会]|马上就好/u;
      while (Date.now() < expires) {
        signal.throwIfAborted();
        if (!isTarget()) throw new Error('Muse 已离开指定会话');
        const draft = await input.evaluate(element => (element.value ?? element.textContent ?? '').trim(),
          undefined, { timeout: 3000 });
        const reply = draft ? '' : extractReply(beforeTexts, await readConversation(input), question);
        if (reply !== lastReply || await hasVisible(stopLocator) || await hasVisible(loadingLocator)) {
          lastReply = reply;
          lastChangeAt = Date.now();
        } else if (reply && Date.now() - lastChangeAt >= idleMs) {
          if (!waitingAsync && asyncHint.test(reply)) {
            waitingAsync = true;
            asyncBaseReply = reply;
            expires = Math.max(expires, Date.now() + 90000);
            console.log('[Muse] 检测到异步生成任务，继续等待最终结果和文件...');
          } else if (waitingAsync && reply === asyncBaseReply) {
            // Still waiting for the async follow-up message / file.
          } else {
            return reply;
          }
        }
        await delay(175, undefined, { signal });
      }
      if (waitingAsync && asyncBaseReply) return asyncBaseReply;
      throw new Error(lastReply ? 'Muse 回复等待稳定超时' : '未检测到 Muse 新回复文本');
    }

    async function collectMediaUrls(input) {
      return input.evaluate(composer => {
        const main = composer.closest('main, [role="main"]')
          ?? document.querySelector('main, [role="main"]') ?? document.body;
        const urls = [];
        for (const img of main.querySelectorAll('img[src]')) {
          if (img.closest('aside, nav, header, footer, form')) continue;
          const rect = img.getBoundingClientRect();
          if (rect.width < 80 || rect.height < 80) continue;
          const src = img.currentSrc || img.src;
          if (src) urls.push({ kind: 'image', url: src, name: img.alt || '' });
        }
        for (const a of main.querySelectorAll('a[download], a[href^="blob:"], a[href*="/download"], a[href*="/file"], a[href*=".pdf"]')) {
          if (a.closest('aside, nav, header, footer')) continue;
          if (a.href) urls.push({ kind: 'file', url: a.href, name: a.getAttribute('download') || a.textContent?.trim() || '' });
        }
        return urls;
      }).catch(() => []);
    }

    const fileBadgeLocator = page.getByText(/^(PDF|DOCX|DOC|XLSX|PPTX|ZIP|CSV)$/);

    async function captureClickedCardDownload(beforeBadgeCount, expectFile, replyText = '') {
      // Muse often renders the PDF/file card 1-3 seconds after the text bubble finishes.
      // In long threads, virtual scrolling can recycle older cards so count may stay equal.
      const waitDeadline = Date.now() + (expectFile ? 6000 : 2000);
      let afterBadgeCount = await fileBadgeLocator.count().catch(() => 0);
      while (afterBadgeCount <= beforeBadgeCount && Date.now() < waitDeadline) {
        await delay(300);
        afterBadgeCount = await fileBadgeLocator.count().catch(() => 0);
      }
      const hasNewCard = afterBadgeCount > beforeBadgeCount ||
        (expectFile && afterBadgeCount > 0 && /来了|做好了|整理好了|发了|模拟卷|清单|PDF|DOCX|XLSX/iu.test(replyText));
      if (!hasNewCard) return [];
      const outDir = resolve('./muse-downloads');
      await mkdir(outDir, { recursive: true });
      try {
        const card = fileBadgeLocator.last();
        const badge = (await card.textContent().catch(() => 'PDF'))?.trim() || 'PDF';
        await card.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        // Right-click the file card badge to open Muse's custom context menu containing "下载".
        await card.click({ button: 'right', timeout: 3000 });
        const dlItem = page.getByText(/^(下载|Download)$/i).last();
        await dlItem.waitFor({ state: 'visible', timeout: 3000 });
        const dlPromise = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
        await dlItem.click({ timeout: 3000 });
        const dl = await dlPromise;
        await page.keyboard.press('Escape').catch(() => {});
        if (dl) {
          const filename = dl.suggestedFilename() || `muse-file-${Date.now()}.${badge.toLowerCase()}`;
          const filePath = join(outDir, `${Date.now()}-${filename}`);
          await dl.saveAs(filePath);
          console.log('[Muse] 已通过右键下载文件:', filename);
          return [{ kind: 'file', path: filePath, name: filename, mimeType: 'application/octet-stream' }];
        }
        console.warn('[Muse] 点击下载后未捕获到浏览器下载事件');
      } catch (e) {
        await page.keyboard.press('Escape').catch(() => {});
        console.warn('[Muse] 卡片右键下载失败:', e.message);
      }
      return [];
    }

    async function downloadNewMedia(beforeList, afterList) {
      const seen = new Set(beforeList.map(item => item.url));
      const allFresh = afterList.filter(item => item.url && !seen.has(item.url));
      // Only keep the latest generated image (avoid re-sending older lazy-loaded images from previous turns).
      const freshImages = allFresh.filter(item => item.kind === 'image').slice(-1);
      const freshFiles = allFresh.filter(item => item.kind !== 'image').slice(-2);
      const fresh = [...freshImages, ...freshFiles];
      if (!fresh.length) return [];
      const outDir = resolve('./muse-downloads');
      await mkdir(outDir, { recursive: true });
      const saved = [];
      const extMap = {
        'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
        'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
      };
      for (let i = 0; i < Math.min(fresh.length, 4); i++) {
        const item = fresh[i];
        try {
          let buf = null;
          let mime = '';
          if (/^https?:\/\//i.test(item.url)) {
            // Use Playwright context request to bypass browser CORS while preserving cookies
            const res = await page.request.get(item.url, { timeout: 20000 });
            if (res.ok()) {
              mime = (res.headers()['content-type'] || '').split(';')[0].trim().toLowerCase();
              buf = await res.body();
            } else {
              console.warn('[Muse] 媒体下载 HTTP 失败:', res.status(), item.url.slice(0, 120));
            }
          }
          if (!buf) {
            const data = await page.evaluate(async (url) => {
              const res = await fetch(url);
              if (!res.ok) return null;
              const ct = res.headers.get('content-type')?.split(';')[0] || '';
              const bytes = new Uint8Array(await res.arrayBuffer());
              if (!bytes.length || bytes.length > 25 * 1024 * 1024) return null;
              let binary = '';
              for (let j = 0; j < bytes.length; j += 8192) {
                binary += String.fromCharCode(...bytes.subarray(j, j + 8192));
              }
              return { mime: ct, b64: btoa(binary) };
            }, item.url);
            if (data) {
              mime = data.mime.toLowerCase();
              buf = Buffer.from(data.b64, 'base64');
            }
          }
          if (!buf || !buf.length || buf.length > 25 * 1024 * 1024) continue;
          const ext = extMap[mime] || (item.kind === 'image' ? '.png' : '.bin');
          const safeBase = (item.name || `muse-${Date.now()}-${i}`).replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 60);
          const filename = safeBase.includes('.') ? safeBase : safeBase + ext;
          const filePath = join(outDir, `${Date.now()}-${filename}`);
          await writeFile(filePath, buf);
          console.log('[Muse] 已下载媒体:', filename, `(${buf.length} bytes, ${mime || 'unknown'})`);
          saved.push({ kind: mime.startsWith('image/') || item.kind === 'image' ? 'image' : 'file', path: filePath, name: filename, mimeType: mime || 'image/png' });
        } catch (err) {
          console.warn('[Muse] 媒体下载失败:', item.url.slice(0, 120), err?.message || err);
        }
      }
      return saved;
    }

    async function answer(text, { signal, image, attachment, sessionUrl: nextSessionUrl, returnFiles = false }) {
      signal.throwIfAborted();
      const upload = attachment ?? image;
      if (nextSessionUrl) targetUrl = checkedUrl(nextSessionUrl);
      const expires = Date.now() + timeoutMs;
      if (!isTarget()) {
        console.log('[Muse] 切换会话页面:', targetUrl);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 30000) });
        while (!isTarget() || !(await firstVisible(inputLocator))) {
          signal.throwIfAborted();
          if (page.isClosed() || Date.now() >= expires) {
            throw new Error('Muse 切换会话超时，请检查登录状态和会话 URL');
          }
          await delay(250, undefined, { signal });
        }
        // Wait for Muse SPA hydration and WebSocket connection after route change.
        await delay(1200, undefined, { signal });
      }
      const actionOptions = () => {
        signal.throwIfAborted();
        if (!isTarget()) throw new Error('Muse 已离开指定会话');
        const remaining = expires - Date.now();
        if (remaining <= 0) throw new Error('Muse 回复等待超时');
        return { timeout: remaining };
      };
      actionOptions();
      while (await hasVisible(stopLocator)) {
        actionOptions();
        await delay(175, undefined, { signal });
      }
      const input = await firstVisible(inputLocator);
      if (!input) {
        throw new Error('找不到 Muse 输入框，请检查 MUSE_INPUT_SELECTOR');
      }
      const beforeTexts = await readConversation(input);
      const beforeMedia = returnFiles ? await collectMediaUrls(input) : [];
      const beforeBadges = returnFiles ? await fileBadgeLocator.count().catch(() => 0) : 0;
      let submitted = false;
      try {
        await input.fill(text, actionOptions());
        if (upload) {
          const isImage = !upload.mimeType || upload.mimeType.startsWith('image/');
          const fileInputs = page.locator('input[type="file"]');
          const picker = await fileInputs.evaluateAll((inputs, imgOnly) => inputs.findIndex(el => {
            if (el.disabled) return false;
            if (!el.accept || el.accept.includes('*')) return true;
            return imgOnly ? /image|\.(png|jpe?g|webp|gif)/i.test(el.accept) : /pdf|doc|txt|application/i.test(el.accept);
          }), isImage);
          if (picker >= 0) {
            await fileInputs.nth(picker).setInputFiles(upload, actionOptions());
          } else {
            const attach = page.getByRole('button', { name: /attach|add files|upload|附件|添加文件|上传/i }).first();
            const options = actionOptions();
            const [chooser] = await Promise.all([
              page.waitForEvent('filechooser', { timeout: Math.min(options.timeout, 6000) }),
              attach.click({ timeout: Math.min(options.timeout, 6000) }),
            ]);
            await chooser.setFiles(upload, actionOptions());
          }
          console.log('[Muse] 已选择附件:', upload.name);
        }
        let sendButton = await firstVisible(sendLocator);
        if (!sendButton) {
          // Wait briefly for the send button to become enabled after fill or attachment processing.
          const until = Math.min(expires, Date.now() + (upload ? 5000 : 2000));
          while (!sendButton && Date.now() < until) {
            actionOptions();
            await delay(175, undefined, { signal });
            sendButton = await firstVisible(sendLocator);
          }
        }
        submitted = true;
        const triggerSend = async () => {
          const btn = await firstVisible(sendLocator);
          if (btn) await btn.click(actionOptions());
          else await input.press('Enter', actionOptions());
        };
        await triggerSend();

        const confirmationDeadline = Math.min(expires, Date.now() + 25000);
        let lastSendAt = Date.now();
        for (;;) {
          const draft = await input.evaluate(element => (element.value ?? element.textContent ?? '').trim(),
            undefined, actionOptions());
          if (!draft) break;
          if (Date.now() >= confirmationDeadline) throw new Error('Muse 提交未确认：图文或文字仍在输入框');
          if (Date.now() - lastSendAt >= 1500) {
            await triggerSend();
            lastSendAt = Date.now();
          }
          await delay(175, undefined, { signal });
        }
        console.log('[Muse] 输入框已清空，等待本轮回复');
        const reply = await waitForReply(input, beforeTexts, text, signal, expires);
        let files = [];
        if (returnFiles) {
          const expectImage = /画[一了张幅个]|生[成出]?图|插画|海报|配图|画好/iu.test(text + '\n' + reply);
          const mediaDeadline = Date.now() + (expectImage ? 6000 : 2000);
          let afterMedia = await collectMediaUrls(input);
          const beforeUrls = new Set(beforeMedia.map(item => item.url));
          while (!afterMedia.some(item => item.url && !beforeUrls.has(item.url)) && Date.now() < mediaDeadline) {
            await delay(300, undefined, { signal });
            afterMedia = await collectMediaUrls(input);
          }
          files = await downloadNewMedia(beforeMedia, afterMedia);
        }
        if (returnFiles && !files.some(f => f.kind === 'file')) {
          const expectFile = /pdf|word|docx|excel|xlsx|ppt|文件|文档|表格/iu.test(text);
          const clicked = await captureClickedCardDownload(beforeBadges, expectFile, reply);
          if (clicked.length) files = [...files, ...clicked];
        }
        submitted = false;
        return returnFiles ? { text: reply, files } : reply;
      } finally {
        if (submitted && !signal.aborted && isTarget()) {
          const stop = await firstVisible(stopLocator).catch(() => undefined);
          await stop?.click({ timeout: 1500 }).catch(() => {});
          // Clear any unsent draft left in the input box after a timeout/network error.
          await input.fill('', { timeout: 1500 }).catch(() => {});
        }
      }
    }

    return {
      answer,
      async close() {
        signal.removeEventListener('abort', closeOnAbort);
        if (ownsContext) await context.close().catch(() => {});
        else await page.close().catch(() => {});
      },
    };
  } catch (error) {
    signal.removeEventListener('abort', closeOnAbort);
    if (ownsContext) await context.close().catch(() => {});
    else await page.close().catch(() => {});
    throw error;
  }
}

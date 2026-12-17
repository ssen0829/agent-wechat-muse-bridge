import { access, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
const execFileAsync = promisify(execFile);
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { openMuseBrowser, openMuseContext } from './muse-browser.mjs';

const namedMention = /@whilesleep(?=$|[^\p{L}\p{N}_])/iu;

export function questionFrom(message, prefix = '/muse', selfId = '') {
  if (!(message.type === 1 || message.quote) || typeof message.body !== 'string') return '';
  let text = message.body.trim();
  const hasPrefix = text.toLowerCase().startsWith(prefix.toLowerCase());
  const atUsers = Array.isArray(message.atUserList)
    ? message.atUserList : String(message.atUserList ?? '').split(/[,;\s]+/u);
  const mentions = Array.isArray(message.mentions) ? message.mentions : message.mentions?.userIds;
  const targetsSelf = message.mentions?.self === true ||
    Boolean(selfId && (atUsers.includes(selfId) || mentions?.includes(selfId)));
  if (!(hasPrefix || namedMention.test(text) || targetsSelf)) return '';
  if (hasPrefix) text = text.slice(prefix.length).trimStart();
  return text.replace(/^@[^\s]+\s*/u, '').replace(namedMention, '').trim();
}

const mediaLabels = {
  3: '[发送了一张图片]', 34: '[发送了一条语音]', 43: '[发送了一段视频]',
  47: '[发送了一个表情]', 48: '[分享了位置]', 49: '[分享了链接、文件或其他内容]',
  62: '[发送了一段视频]',
};

function messageContext(message) {
  const body = typeof message.body === 'string' ? message.body.trim() : '';
  if (message.quote) return [body, quoteContext(message.quote)].filter(Boolean).join('\n');
  if (message.type === 1) return body;
  return mediaLabels[message.type] ?? (message.senderId ? '[发送了其他类型的消息]' : '');
}

export function quoteContext(quote, original) {
  if (!quote) return '';
  if (quote.state === 'recalled') return '[引用的消息已撤回]';
  const text = quote.embeddedText?.trim() || (original && !original.quote ? messageContext(original) : original?.body?.trim());
  if (!text) return mediaLabels[quote.type] ? '[引用] ' + mediaLabels[quote.type] : '[引用了一条消息，原文不可用]';
  const sender = quote.senderName || original?.senderName || original?.senderId;
  return '[引用] ' + (sender ? sender + ': ' : '') + text.slice(0, 2000);
}

const GROUP_HISTORY_LIMIT = 30;
const GROUP_HISTORY_TEXT_LIMIT = 6000;

export function groupPrompt(history, sender, question, general = false, groupProfile = "") {
  const lines = [];
  let remaining = GROUP_HISTORY_TEXT_LIMIT;
  for (const entry of history.slice(-GROUP_HISTORY_LIMIT).reverse()) {
    const line = entry.sender + ': ' + entry.text;
    if (line.length + 1 > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return [
    ...(groupProfile ? ['【本群固定设定】', groupProfile] : []),
    '【群聊最近记录】',
    ...lines.reverse(),
    '【当前向你提问】',
    sender + ': ' + question,
    general
      ? '（请以通用群助手身份简短回答当前问题。群聊记录仅供参考，缺少信息就直说。若用户要求生成 PDF/Word/图片等文件，直接用工具生成并提供下载，系统会自动发回群里。只输出回复正文。）'
      : '（请直接以群成员身份简短自然地回复当前提问，不要重复输出格式标签。若用户要求生成 PDF/Word/图片等文件，直接用工具生成并提供下载，系统会自动发回群里。）',
  ].join('\n');
}

export function replyText(text, prefix) {
  if (!text.trimStart().toLowerCase().startsWith(prefix.toLowerCase())) return text;
  const label = prefix.startsWith('【') ? 'Muse 回复' : '【Muse 回复】';
  return label + '\n' + text;
}

export async function* sseEvents(body, signal) {
  // SSE uses UTF-8 and permits CRLF, LF, or CR as the line ending.
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let line = '';
  let data = [];
  let afterCR = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) return;
      for (const char of value) {
        const skip = char === '\n' && afterCR;
        afterCR = char === '\r';
        if (skip) continue;
        if (char !== '\n' && char !== '\r') {
          line += char;
          if (line.length > 1024 * 1024) throw new Error('SSE 行过长');
          continue;
        }
        if (!line && data.length) {
          const event = JSON.parse(data.join('\n'));
          data = [];
          yield event;
        } else if (line === 'data' || line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        }
        line = '';
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('请设置 ' + name);
  return value;
}

function positiveInt(name, fallback, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(name + ' 必须是 1 至 ' + max + ' 的整数');
  }
  return value;
}

function boolean(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (!['true', 'false'].includes(value)) throw new Error(name + ' 只能设为 true 或 false');
  return value === 'true';
}

function* chunks(text) {
  let part = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 12000) {
      yield part;
      part = '';
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  if (part) yield part;
}

export function generalQuestion(message, selfId) {
  const users = message.mentions?.userIds ?? message.atUserList ?? [];
  const ids = Array.isArray(users) ? users : String(users).split(/[,;\s]+/u);
  if (message.direction === 'outgoing' || message.fromSelf ||
      !(message.type === 1 || message.quote) || typeof message.body !== 'string' ||
      !(message.mentions?.self === true || ids.includes(selfId))) return '';
  return message.body.replace(/@[^@\r\n\u2005]+\u2005/gu, '').trim()
    .replace(/^@[^\s]+\s+/u, '').trim();
}

export function generalSessions(value) {
  const config = JSON.parse(value);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('GENERAL_GROUP_SESSIONS 必须是 JSON 对象');
  const sessions = new Map();
  for (const [group, value] of Object.entries(config)) {
    if (!/^\d+@chatroom$/.test(group)) throw new Error('通用号群 ID 无效');
    const url = new URL(value);
    if (url.origin !== 'https://muse.ai' || url.username || url.password || !/^\/thread\/[^/]+\/?$/.test(url.pathname)) {
      throw new Error('每个群必须绑定 Muse 专用会话链接');
    }
    const key = url.pathname.replace(/\/$/, '');
    if ([...sessions.values()].some(link => new URL(link).pathname.replace(/\/$/, '') === key)) {
      throw new Error('不同群必须绑定不同的 Muse 会话');
    }
    sessions.set(group, url.href);
  }
  if (!sessions.size) throw new Error('通用号至少需要配置一个群');
  return sessions;
}

export async function run() {
  const base = new URL(process.env.WECHAT_URL || 'http://localhost:6174');
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
      || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('WECHAT_URL 必须为本机 HTTP 根地址');
  }
  const token = required('WECHAT_TOKEN');
  const account = required('WECHAT_ACCOUNT');
  const general = process.argv.includes('--general');
  const extra = process.env.EXTRA_GROUP_SESSIONS?.trim();
  const sessions = general ? generalSessions(required('GENERAL_GROUP_SESSIONS')) :
    extra ? generalSessions(extra) : new Map();
  const profilesFile = new URL('./group-profiles.json', import.meta.url);
  let groupProfiles = {};
  let groupProfilesMtime = -1;
  async function loadGroupProfiles(strict = false) {
    try {
      const info = await stat(profilesFile);
      if (info.mtimeMs === groupProfilesMtime) return;
      const parsed = JSON.parse(await readFile(profilesFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          Object.entries(parsed).some(([id, profile]) => !/^\d+@chatroom$/.test(id) || typeof profile !== 'string')) {
        throw new Error('group-profiles.json 必须是群 ID 到设定文字的 JSON 对象');
      }
      groupProfiles = parsed;
      groupProfilesMtime = info.mtimeMs;
      if (!strict) console.log('[配置] 已热加载 group-profiles.json');
    } catch (error) {
      if (error.code === 'ENOENT') {
        groupProfiles = {};
        groupProfilesMtime = -1;
        return;
      }
      if (strict) throw error;
      console.warn('[配置] 热加载 group-profiles.json 失败，继续使用旧配置:', error.message);
    }
  }
  await loadGroupProfiles(true);
  const alertWxid = process.env.ALERT_WXID?.trim() || '';
  const morningBriefGroup = process.env.MORNING_BRIEF_GROUP?.trim() || '';
  const morningBriefTime = process.env.MORNING_BRIEF_TIME?.trim() || '08:30';
  const morningBriefPrompt = process.env.MORNING_BRIEF_PROMPT?.trim()
    || '请用小呆呆的轻松口吻，联网整理一份今日早报发到初中同学群：包含今天日期与星期、3~5条今天值得一看的科技/社会/热搜简讯（每条一句话，精炼不啰嗦），最后附一句自然不鸡汤的早安问候。直接输出发给群里的正文，不要输出任何格式标签。';
  let lastBriefDate = '';
  let consecutiveFailures = 0;
  let lastAlertAt = 0;
  const selfId = general ? required('WECHAT_SELF_WXID') : process.env.WECHAT_SELF_WXID?.trim() || account;
  const groups = new Set([...sessions.keys(), ...(general ? [] : required('GROUP_WHITELIST').split(',').map(id => id.trim()).filter(Boolean))]);
  if (!groups.size || [...groups].some(id => !id.endsWith('@chatroom'))) {
    throw new Error('GROUP_WHITELIST 必须填写以 @chatroom 结尾的群 ID');
  }
  const sessionUrl = general ? null : required('MUSE_SESSION_URL');
  const headless = boolean('HEADLESS', 'false');
  const userDataDir = process.env.MUSE_USER_DATA_DIR?.trim() || (general ? './muse-general-profiles' : './muse-user-data');
  const quoteReplies = boolean('QUOTE_REPLIES', 'true');
  const timeoutMs = positiveInt('MUSE_TIMEOUT_MS', 45000, 600000);
  const triggerPrefix = process.env.TRIGGER_PREFIX?.trim() || '/muse';
  const queueLimit = positiveInt('QUEUE_LIMIT', 32, 1000);
  const shutdown = new AbortController();
  const { signal } = shutdown;
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  const path = '/v1/accounts/' + encodeURIComponent(account);
  const queue = [];
  const groupHistory = new Map();
  const memberNames = new Map();
  let worker;
  let museBrowser;
  let museContext;
  const browsers = new Map();
  const memoryDir = join('group-memory', createHash('sha256').update(account).digest('hex'));
  const memoryPath = group => join(memoryDir, group + '.json');
  if (sessions.size) {
    await mkdir(memoryDir, { recursive: true });
    for (const group of groups) {
      try {
        const rows = JSON.parse(await readFile(memoryPath(group), 'utf8'));
        if (!Array.isArray(rows)) throw new Error('群记忆格式错误');
        groupHistory.set(group, rows.filter(row => typeof row?.sender === 'string' && typeof row.text === 'string').slice(-GROUP_HISTORY_LIMIT));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  let cursor;

  async function request(endpoint, options = {}) {
    const response = await fetch(new URL(path + endpoint, base), {
      ...options,
      redirect: 'error',
      signal: options.signal ?? AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: { Authorization: 'Bearer ' + token, ...options.headers },
    });
    const isSend = endpoint === '/sends' || endpoint.startsWith('/sends/');
    if (isSend) {
      const body = await response.clone().text();
      console.log('[微信] 发送接口', JSON.stringify({ httpStatus: response.status, body }));
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      const route = (options.method ?? 'GET') + ' ' + path + endpoint;
      const error = new Error(`Agent WeChat ${route}: HTTP ${response.status} ${response.statusText} ${detail}`.trim());
      error.status = response.status;
      if (response.status === 409) {
        error.message += '。AgentWechat 账号未登录或已离线，请先在桌面端扫码登录（若已登录，请查看上方冲突详情）';
      }
      throw error;
    }
    return response;
  }

  async function senderName(message) {
    const id = message.senderId;
    const fallback = message.senderName || id || (message.direction === 'outgoing' ? '当前账号' : '未知成员');
    if (!id) return fallback;
    const key = JSON.stringify([message.threadId, id]);
    if (memberNames.has(key)) return memberNames.get(key);
    try {
      const url = '/groups/' + encodeURIComponent(message.threadId) + '/members/' + encodeURIComponent(id);
      const lookup = await (await request(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
      })).json();
      const member = lookup.member;
      const name = member?.roomDisplayName || member?.displayName || member?.nickname || fallback;
      if (memberNames.size >= 512) memberNames.delete(memberNames.keys().next().value);
      memberNames.set(key, name);
      return name;
    } catch {
      return fallback;
    }
  }

  async function loadImage(...ids) {
    for (const id of new Set(ids)) {
      if (!id) continue;
      try {
        const response = await request('/messages/' + encodeURIComponent(id) + '/image?quality=best');
        const mimeType = response.headers.get('content-type')?.split(';')[0];
        const extension = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mimeType];
        if (!extension) {
          await response.body?.cancel();
          throw new Error('不支持的图片类型');
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length || buffer.length > 10 * 1024 * 1024) throw new Error('图片为空或超过 10 MiB');
        return { name: 'wechat-image.' + extension, mimeType, buffer };
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn('[微信] 图片读取失败', error.message);
      }
    }
  }

  async function loadFile(...ids) {
    const extByMime = {
      'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv',
      'application/json': 'json', 'application/msword': 'doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.ms-excel': 'xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    };
    for (const id of new Set(ids)) {
      if (!id) continue;
      for (const route of ['/file', '/attachment']) {
        try {
          const response = await request('/messages/' + encodeURIComponent(id) + route);
          const mimeType = response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream';
          const disp = response.headers.get('content-disposition') || '';
          const nameMatch = disp.match(/filename\*?=(?:UTF-8'')?["']?([^"';\r\n]+)["']?/i);
          let name = nameMatch ? decodeURIComponent(nameMatch[1]) : '';
          if (!name) name = 'wechat-file.' + (extByMime[mimeType] || 'bin');
          const buffer = Buffer.from(await response.arrayBuffer());
          if (!buffer.length || buffer.length > 20 * 1024 * 1024) throw new Error('文件为空或超过 20 MiB');
          return { name, mimeType, buffer };
        } catch (error) {
          if (signal.aborted) throw error;
          if (error.status === 404) continue;
          console.warn('[微信] 文件读取失败', error.message);
        }
      }
    }
  }

  async function answer(text, attachment, group) {
    if (!general) {
      return museBrowser.answer(text, { signal, attachment, sessionUrl: sessions.get(group) ?? sessionUrl, returnFiles: true });
    }
    if (!sessions.has(group)) return museBrowser.answer(text, { signal, attachment, returnFiles: true });
    let browser = browsers.get(group);
    if (!browser) {
      if (!museContext) {
        const context = await openMuseContext({ userDataDir: general ? userDataDir : "./muse-general-profiles", headless, timeoutMs });
        museContext = context;
        context.once('close', () => {
          if (museContext !== context) return;
          museContext = undefined;
          for (const browser of browsers.values()) void browser.close();
          browsers.clear();
        });
      }
      browser = await openMuseBrowser({
        sessionUrl: sessions.get(group), headless, userDataDir, timeoutMs, signal, context: museContext,
      });
      browsers.set(group, browser);
    }
    try {
      return await browser.answer(text, { signal, attachment, returnFiles: true });
    } catch (error) {
      browsers.delete(group);
      await browser.close();
      throw error;
    }
  }

  async function send(job, message, text) {
    let index = 0;
    for (const part of chunks(text)) {
      const key = createHash('sha256').update(JSON.stringify([job.threadId, job.messageId, index++])).digest('hex');
      const payload = { threadId: job.threadId, text: replyText(part, triggerPrefix) };
      if (quoteReplies && message.serverId) {
        payload.quote = { messageId: message.id, serverId: message.serverId };
      }
      async function submit(body, suffix) {
        let intent = await (await request('/sends', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'muse-' + key + suffix },
          body: JSON.stringify(body),
        })).json();
        const expires = Date.now() + 20000;
        while (['queued', 'submitting'].includes(intent.state) && Date.now() < expires) {
          await delay(500, undefined, { signal });
          try {
            intent = await (await request('/sends/' + encodeURIComponent(intent.id))).json();
          } catch (error) {
            throw new Error('微信发送结果未知，' + error.message);
          }
        }
        if (intent.state !== 'accepted') {
          const error = new Error(`微信发送 ${intent.id} 状态 ${intent.state}，errorCode=${intent.errorCode ?? '无'}`);
          error.rejected = ['failed', 'cancelled'].includes(intent.state);
          throw error;
        }
      }
      try {
        await submit(payload, '');
      } catch (error) {
        // A timeout or unknown outcome may already have delivered the quote.
        if (!payload.quote || signal.aborted ||
            !(error.rejected || (error.status >= 400 && error.status < 500 && error.status !== 408))) throw error;
        console.warn('[微信] 引用发送失败，重试纯文本', error.message);
        const { quote, ...plain } = payload;
        await submit(plain, '-plain');
      }
    }
  }

  async function findWxCli() {
    const candidates = [
      process.env.WX_CLI_PATH?.trim(),
      'C:\\Program Files\\AgentWechat\\wx.exe',
      'C:\\Program Files (x86)\\AgentWechat\\wx.exe',
      'D:\\AgentWechat\\wx.exe',
      join(process.env.LOCALAPPDATA || '', 'AgentWechat', 'wx.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'AgentWechat', 'wx.exe'),
    ].filter(Boolean);
    for (const c of candidates) {
      try { await access(c); return c; } catch {}
    }
    // Auto-discover wx.exe next to the running agent-wechat.exe process
    try {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-Command',
        "(Get-Process -Name 'agent-wechat' -ErrorAction SilentlyContinue | Select-Object -First 1).Path",
      ], { timeout: 5000 });
      const exe = stdout.trim();
      if (exe) {
        const sibling = join(dirname(exe), 'wx.exe');
        await access(sibling);
        return sibling;
      }
    } catch {}
    return 'wx.exe';
  }

  async function sendFile(job, file) {
    try {
      const wx = await findWxCli();
      const flag = file.kind === 'image' ? '--image' : '--file';
      await execFileAsync(wx, [
        '--server', base.origin,
        '--account', account,
        'messages', 'send', job.threadId,
        flag, file.path,
      ], { timeout: 30000, env: { ...process.env, AGENT_WECHAT_TOKEN: token } });
      console.log('[微信] 已通过 wx CLI 发送 Muse 生成附件:', file.name);
    } catch (error) {
      console.warn('[微信] 附件发送失败:', file.name, error.message);
    } finally {
      await unlink(file.path).catch(() => {});
    }
  }

  async function drain() {
    while (queue.length && !signal.aborted) {
      const job = queue.shift();
      try {
        if (job.kind === 'morning_brief') {
          console.log('[早报] 开始生成今日早报 ->', job.threadId);
          const result = await answer(job.prompt, undefined, job.threadId);
          const briefText = typeof result === 'string' ? result : result?.text;
          if (briefText) {
            await send(job, {}, briefText);
            console.log('[早报] 今日早报已发送到', job.threadId);
          }
          continue;
        }
        const message = await (await request('/messages/' + encodeURIComponent(job.messageId))).json();
        if (message.threadId !== job.threadId || message.id !== job.messageId) continue;
        console.log('[微信] 消息详情', JSON.stringify({
          kind: 'message.committed', threadId: job.threadId,
          sender: message.senderId ?? (job.direction === 'outgoing' || message.fromSelf ? '当前账号' : null),
          direction: message.direction ?? job.direction, fromSelf: message.fromSelf,
          text: typeof message.body === 'string' ? message.body.slice(0, 200) : null,
        }));
        const isolated = sessions.has(job.threadId);
        const question = isolated ? generalQuestion(message, selfId) : questionFrom(message, triggerPrefix, selfId);
        const history = groupHistory.get(job.threadId) ?? [];
        let original;
        const quote = message.quote;
        if (quote?.serverId && quote.state !== 'recalled' && !quote.embeddedText?.trim()) {
          try {
            const url = '/threads/' + encodeURIComponent(job.threadId) + '/messages?limit=100';
            const page = await (await request(url, {
              signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
            })).json();
            original = page.items?.find(item => item.threadId === job.threadId && item.serverId === quote.serverId);
          } catch {
            // Quote text can be absent from the local message store.
          }
        }
        const quoted = quoteContext(quote, original);
        const context = quote ? [message.body?.trim(), quoted].filter(Boolean).join('\n') : messageContext(message);
        const sender = context || question ? await senderName(message) : '';
        const formattedQuestion = [question, quoted].filter(Boolean).join('\n');
        await loadGroupProfiles();
        const prompt = question ? groupPrompt(history, sender, formattedQuestion, isolated, groupProfiles[job.threadId]?.trim()) : '';
        if (context) {
          history.push({
            sender,
            text: context.slice(0, 2000),
            imageId: message.type === 3 ? message.id : undefined,
            fileId: message.type === 49 ? message.id : undefined,
            seenAt: Date.now(),
          });
          if (history.length > GROUP_HISTORY_LIMIT) history.shift();
          groupHistory.set(job.threadId, history);
          if (isolated) {
            const file = memoryPath(job.threadId);
            await writeFile(file + '.tmp', JSON.stringify(history), { mode: 0o600 });
            await rename(file + '.tmp', file);
          }
        }
        if (!question) {
          if (job.direction === 'outgoing' || job.fromSelf || message.fromSelf) console.log('[微信] 自发消息跳过：类型或前缀不匹配', job.messageId, message.type);
          continue;
        }
        console.log('[微信] 已触发 Muse', job.threadId, job.direction, job.messageId);
        let reply;
        let replyFiles = [];
        try {
          const quotedPicture = quote?.type === 3 && quote.state !== 'recalled';
          const quotedFile = quote?.type === 49 && quote.state !== 'recalled';
          const recent = !quote
            ? history.findLast(entry => (entry.imageId || entry.fileId) && (
              Date.now() - entry.seenAt < 2 * 60_000 ||
              (/锐评|这[张幅]图|看图|图片|照片|文档|文件|pdf|word|总结|分析/iu.test(question) && Date.now() - entry.seenAt < 5 * 60_000)
            ))
            : undefined;
          let attachment;
          let attachKind = '';
          if (quotedPicture) {
            attachment = await loadImage(message.id, original?.type === 3 ? original.id : null);
            attachKind = '图片';
          } else if (quotedFile) {
            attachment = await loadFile(message.id, original?.type === 49 ? original.id : null);
            attachKind = '文件';
          } else if (recent?.imageId) {
            attachment = await loadImage(recent.imageId);
            attachKind = '图片';
          } else if (recent?.fileId) {
            attachment = await loadFile(recent.fileId);
            attachKind = '文件';
          }
          const attachNote = recent && attachment ? `\n（附件是本群刚才发的${attachKind}。）`
            : (quotedPicture || quotedFile || recent) && !attachment ? `\n（${attachKind || '附件'}未能读取，仅根据现有文字回复。）` : '';
          const result = await answer(prompt + attachNote, attachment, job.threadId);
          reply = typeof result === 'string' ? result : result?.text;
          replyFiles = typeof result === 'object' && Array.isArray(result?.files) ? result.files : [];
          if (!reply && !replyFiles.length) throw new Error('没有收到可关联的完整文本回复');
          consecutiveFailures = 0;
        } catch (error) {
          if (signal.aborted) break;
          console.error('Muse 请求未完成', job.messageId, error.message);
          consecutiveFailures++;
          if (alertWxid && consecutiveFailures >= 3 && Date.now() - lastAlertAt > 15 * 60_000) {
            lastAlertAt = Date.now();
            const alertText = `【小呆呆告警】连续 ${consecutiveFailures} 次回复失败（最近报错：${error.message}），请检查服务器网络/代理或 Muse 登录状态。`;
            void request('/sends', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ to: alertWxid, text: alertText, clientId: 'alert-' + Date.now() }),
            }).catch(e => console.error('告警发送失败', e.message));
          }
          continue;
        }
        if (reply) {
          console.log('[Muse] 成功提取回复: ' + reply);
          await send(job, message, reply);
          console.log('[微信] Hub 已确认发送', job.threadId, job.messageId);
        }
        for (let i = 0; i < replyFiles.length; i++) {
          await sendFile(job, replyFiles[i], i);
        }
      } catch (error) {
        if (!signal.aborted) console.error('处理失败', job.messageId, error.message);
      }
    }
  }

  const stopFile = process.env.BRIDGE_STOP_FILE;
  const stopWatcher = stopFile ? setInterval(() => {
    void access(stopFile).then(() => shutdown.abort(), () => {});
  }, 300) : undefined;
  const briefTimer = (morningBriefGroup && /^\d{2}:\d{2}$/.test(morningBriefTime)) ? setInterval(() => {
    const now = new Date();
    const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (hhmm === morningBriefTime && lastBriefDate !== today) {
      lastBriefDate = today;
      if (queue.length < queueLimit) {
        queue.push({ kind: 'morning_brief', threadId: morningBriefGroup, messageId: 'brief-' + today, prompt: morningBriefPrompt });
        worker ??= drain().finally(() => { worker = undefined; });
      }
    }
  }, 30_000) : undefined;
  let reconnectMs = 1000;
  try {
    if (!general) museBrowser = await openMuseBrowser({ sessionUrl, headless, userDataDir, timeoutMs, signal });
    while (!signal.aborted) {
      const stream = new AbortController();
      const streamSignal = AbortSignal.any([signal, stream.signal]);
      const connectTimer = setTimeout(() => stream.abort(), 10000);
      try {
        if (cursor === undefined) {
          const latest = await (await request('/events?newest=true&limit=1', { signal: streamSignal })).json();
          if (!/^\d+$/.test(latest.nextCursor ?? '')) throw new Error('微信事件游标无效');
          cursor = latest.nextCursor;
        }
        const query = '?after=' + encodeURIComponent(cursor);
        const response = await request('/events/stream' + query, {
          signal: streamSignal,
          headers: { Accept: 'text/event-stream' },
        });
        clearTimeout(connectTimer);
        if (!response.headers.get('content-type')?.includes('text/event-stream')) {
          throw new Error('微信返回了非 SSE 响应');
        }
        console.log('已连接微信事件流');
        for await (const event of sseEvents(response.body, streamSignal)) {
          reconnectMs = 1000;
          if (typeof event.cursor === 'string') cursor = event.cursor;
          const job = event.data;
          if (job?.origin === 'local_send') continue;
          console.log('[微信] SSE', JSON.stringify({
            kind: event.kind, threadId: job?.threadId, sender: job?.senderId,
            direction: job?.direction, fromSelf: job?.fromSelf, origin: job?.origin,
            text: typeof job?.text === 'string' ? job.text.slice(0, 200) : undefined,
          }));
          if (event.kind === 'message.committed' && job
              && groups.has(job.threadId)
              && typeof job.messageId === 'string') {
            if (queue.length < queueLimit) {
              queue.push(job);
              worker ??= drain().finally(() => { worker = undefined; });
            } else {
              console.warn('队列已满，丢弃事件', job.messageId);
            }
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        if ([401, 403, 404].includes(error.status)) throw error;
        console.error('微信事件流中断', error.message);
      } finally {
        clearTimeout(connectTimer);
        stream.abort();
      }
      await delay(reconnectMs, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
      reconnectMs = Math.min(reconnectMs * 2, 30000);
    }
  } finally {
    clearInterval(stopWatcher);
    clearInterval(briefTimer);
    shutdown.abort();
    await worker;
    await museBrowser?.close();
    await Promise.all([...browsers.values()].map(browser => browser.close()));
    await museContext?.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}



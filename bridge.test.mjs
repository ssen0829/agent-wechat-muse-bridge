import assert from 'node:assert/strict';
import test from 'node:test';
import { questionFrom, replyText, sseEvents } from './bridge.mjs';

test('accepts prefixed questions from other members and the logged-in account', () => {
  for (const fromSelf of [false, true]) {
    const direction = fromSelf ? 'outgoing' : 'incoming';
    assert.equal(questionFrom({ type: 1, fromSelf, direction, body: '  /muse 1+1等于几  ' }), '1+1等于几');
  }
  assert.equal(questionFrom({ type: 49, quote: {}, body: '!问 天气' }, '!问'), '天气');
});

test('supports case-insensitive commands, WeChat mention spaces and account metadata', () => {
  for (const body of ['/MUSE 问题', '@whilesleep 问题', '@whilesleep\u2005问题', '@whilesleep\u00a0问题']) {
    assert.equal(questionFrom({ type: 1, body }), '问题');
  }
  assert.equal(questionFrom({ type: 1, body: '@昵称\u2005问题', mentions: { userIds: ['wxid_test'] } }, '/muse', 'wxid_test'), '问题');
  assert.equal(questionFrom({ type: 1, body: '问题', atUserList: 'wxid_other,wxid_test' }, '/muse', 'wxid_test'), '问题');
  assert.equal(questionFrom({ type: 1, body: '@whilesleep123 问题' }), '');
});

test('ignores ordinary messages, empty commands and non-text messages', () => {
  for (const body of ['你好', '请用 /muse 问', '/muse  ']) {
    assert.equal(questionFrom({ type: 1, body }), '');
  }
  assert.equal(questionFrom({ type: 3, body: '/muse 问题' }), '');
});

test('bridge replies cannot trigger another turn even if they start with the prefix', () => {
  assert.equal(replyText('普通回复', '/muse'), '普通回复');
  for (const prefix of ['/muse', '【', 'Muse']) {
    const body = replyText('  ' + prefix + ' 示例', prefix);
    assert.equal(questionFrom({ type: 1, direction: 'outgoing', fromSelf: true, body }, prefix), '');
  }
});

test('decodes fragmented UTF-8 and CRLF, ignoring heartbeat comments', async () => {
  const bytes = Buffer.from(': connected\r\n\r\nid: 4\r\ndata: {"cursor":"4",\r\ndata: "body":"你好"}\r\n\r\n');
  const body = ReadableStream.from([...bytes].map(byte => Uint8Array.of(byte)));
  const events = [];
  for await (const event of sseEvents(body, new AbortController().signal)) events.push(event);
  assert.deepEqual(events, [{ cursor: '4', body: '你好' }]);
});


test('extracts only new conversation text after the submitted prompt', async () => {
  const { extractReply } = await import('./muse-browser.mjs');
  assert.equal(extractReply(
    ['旧问题', '旧回答'],
    ['主聊天', '旧回答', '新问题', '我查一下。', '旁聊', '结果找到了。', '消息'],
    '新问题',
  ), '我查一下。\n结果找到了。');
  assert.equal(extractReply(['旧回答'], ['旧回答', '新问题', '消息'], '新问题'), '');
});

test('formats group history separately from the current question', async () => {
  const { groupPrompt } = await import('./bridge.mjs');
  const prompt = groupPrompt([{ sender: '老爹', text: '[发送了一张图片]' }], '小夏', '看看图片');
  assert.match(prompt, /老爹: \[发送了一张图片\]\n【当前向你提问】\n小夏: 看看图片/u);
});

test('requires a newly submitted prompt and rejects serialized chat history', async () => {
  const { extractReply } = await import('./muse-browser.mjs');
  const prompt = '【群聊最近记录】\n【当前向你提问】\n请看图';
  const parts = prompt.split('\n');
  assert.equal(extractReply([], ['旧回答'], prompt), '');
  assert.equal(extractReply(parts, [...parts, '旧回答'], prompt), '');
  assert.equal(extractReply([], [...parts, '用户消息：旧话'], prompt), '');
  assert.equal(extractReply([], [...parts, '图里有人在写字'], prompt), '图里有人在写字');
});

test('general mode requires an actual mention of its account', async () => {
  const { generalQuestion } = await import('./bridge.mjs');
  const message = { type: 1, body: '@助手\u2005你好' };
  assert.equal(generalQuestion(message, 'wxid_bot'), '');
  const tagged = { ...message, mentions: { userIds: ['wxid_bot'] } };
  assert.equal(generalQuestion(tagged, 'wxid_bot'), '你好');
  assert.equal(generalQuestion({ ...tagged, direction: 'outgoing' }, 'wxid_bot'), '');
});

test('general mode validates distinct Muse conversations for each group', async () => {
  const { generalSessions } = await import('./bridge.mjs');
  const config = { '1@chatroom': 'https://muse.ai/thread/a', '2@chatroom': 'https://muse.ai/thread/b' };
  assert.equal(generalSessions(JSON.stringify(config)).size, 2);
  config['2@chatroom'] = 'https://muse.ai/thread/a/?x=2';
  assert.throws(() => generalSessions(JSON.stringify(config)), /不同的 Muse 会话/u);
});

test('adds a fixed profile to the configured group prompt only', async () => {
  const { groupPrompt } = await import('./bridge.mjs');
  assert.match(groupPrompt([], '成员', '你好', true, '测试身份'), /【本群固定设定】\n测试身份/u);
  assert.doesNotMatch(groupPrompt([], '成员', '你好', true), /【本群固定设定】/u);
});

test('excludes the standalone Muse connection status from replies', async () => {
  const { extractReply } = await import('./muse-browser.mjs');
  assert.equal(extractReply([], ['hello', '在呢', 'Connected'], 'hello'), '在呢');
});

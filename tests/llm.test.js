import assert from 'node:assert/strict';
import test from 'node:test';
import { parseKey } from '../lib/cdp.js';
import { StreamAssembler, buildMessages, parseError, readSse } from '../lib/llm.js';

const call = (id, extra = {}) => ({ id, type: 'function', function: { name: 'screenshot', arguments: '{}' }, ...extra });
const history = [
  { role: 'user', content: 'hi', _text: 'hi' },
  { role: 'assistant', content: '', _provider: 'gemini', tool_calls: [call('call_abc', { extra_content: { google: { thought_signature: 'SIG' } } })] },
  { role: 'tool', tool_call_id: 'call_abc', name: 'screenshot', content: 'shot', _images: ['data:image/jpeg;base64,AA'] },
  { role: 'user', content: 'and now?' },
];

test('gemini gets its signature back; images follow as a user message', () => {
  const out = buildMessages('sys', history, { provider: 'gemini' });
  assert.equal(out[2].tool_calls[0].extra_content.google.thought_signature, 'SIG');
  assert.deepEqual(out.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user', 'user']);
  assert.equal(out[4].content[1].image_url.url, 'data:image/jpeg;base64,AA');
  assert.ok(!JSON.stringify(out).includes('"_'));
});

test('mistral gets short matching ids, inline images and no unknown fields', () => {
  const out = buildMessages('sys', history, { provider: 'mistral' });
  const id = out[2].tool_calls[0].id;
  assert.match(id, /^[a-zA-Z0-9]{9}$/);
  assert.equal(out[3].tool_call_id, id);
  assert.equal(out[2].tool_calls[0].extra_content, undefined);
  assert.equal(out[3].content[1].type, 'image_url');
  assert.deepEqual(out.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
});

test('calls made by another provider get a placeholder signature on gemini', () => {
  const other = structuredClone(history);
  other[1]._provider = 'xai';
  const out = buildMessages('sys', other, { provider: 'gemini' });
  assert.equal(out[2].tool_calls[0].extra_content.google.thought_signature, 'skip_thought_signature_validator');
});

test('images are dropped for text-only models', () => {
  assert.ok(!JSON.stringify(buildMessages('s', history, { provider: 'xai', vision: false })).includes('image_url'));
});

test('old page dumps are dropped, the newest always stays', () => {
  const page = (n) => [
    { role: 'assistant', content: '', tool_calls: [call('c' + n)] },
    { role: 'tool', tool_call_id: 'c' + n, name: 'read_page', content: `P${n}` + 'x'.repeat(40_000), _page: true },
  ];
  const tools = buildMessages('s', [{ role: 'user', content: 'q' }, ...page(1), ...page(2)], { provider: 'xai' }).filter((m) => m.role === 'tool');
  assert.match(tools[0].content, /removed/);
  assert.match(tools[1].content, /^P2/);
});

test('very long chats lose whole old turns only', () => {
  const turns = Array.from({ length: 6 }, (_, i) => [
    { role: 'user', content: 'q' + i },
    { role: 'assistant', content: '', tool_calls: [call('t' + i)] },
    { role: 'tool', tool_call_id: 't' + i, name: 'x', content: 'y'.repeat(100_000) },
  ]).flat();
  const out = buildMessages('s', turns, { provider: 'xai' });
  assert.equal(out[1].role, 'user');
  assert.ok(out.length < turns.length && out.some((m) => m.content === 'q5'));
});

test('invalid tool arguments are not sent back to the API', () => {
  const m = [{ role: 'user', content: 'x' }, { role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'click', arguments: '{"ref":' } }] }];
  assert.equal(buildMessages('s', m, { provider: 'xai' })[2].tool_calls[0].function.arguments, '{}');
});

const assemble = (...deltas) => {
  const a = new StreamAssembler();
  for (const delta of deltas) a.push({ choices: [{ delta }] });
  return a.message('gemini');
};

test('split arguments and parallel calls are assembled', () => {
  const m = assemble(
    { content: 'Hel' }, { content: 'lo' },
    { tool_calls: [{ index: 0, id: 'a', function: { name: 'click', arguments: '{"ref"' } }] },
    { tool_calls: [{ index: 0, function: { arguments: ':"e1"}' } }] },
    { tool_calls: [{ index: 1, id: 'b', function: { name: 'wait', arguments: '{"seconds":1}' } }] },
  );
  assert.equal(m.content, 'Hello');
  assert.deepEqual(m.tool_calls.map((c) => [c.id, c.function.arguments]), [['a', '{"ref":"e1"}'], ['b', '{"seconds":1}']]);
});

test('parallel calls without an index, or all at index 0, stay separate', () => {
  const full = (id, name, extra) => ({ id, function: { name, arguments: '{}' }, ...extra });
  assert.equal(assemble({ tool_calls: [full('', 'click'), full('', 'wait')] }).tool_calls.length, 2);
  assert.equal(assemble({ tool_calls: [full('a', 'click', { index: 0 })] }, { tool_calls: [full('b', 'wait', { index: 0 })] }).tool_calls.length, 2);
  const [c] = assemble({ tool_calls: [full('', 'click', { extra_content: { k: 1 } })] }).tool_calls;
  assert.ok(c.id);
  assert.deepEqual(c.extra_content, { k: 1 });
});

test('mistral thinking parts are left out of the reply', () => {
  assert.equal(assemble({ content: [{ type: 'thinking', thinking: [] }, { type: 'text', text: 'ok' }] }).content, 'ok');
});

test('sse survives chunks split anywhere, including inside a character', async () => {
  const bytes = new TextEncoder().encode(': ping\r\n\r\ndata: {"a":"é€"}\n\ndata: {"a":2}\n\ndata: [DONE]\n\n');
  const body = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(new Uint8Array([b])); c.close(); } });
  const got = [];
  for await (const j of readSse(body)) got.push(j.a);
  assert.deepEqual(got, ['é€', 2]);
});

test('retry delay and daily quota are read from gemini errors', () => {
  const e = parseError(429, '[{"error":{"message":"Quota","details":[{"retryDelay":"34s"}]}}]', new Headers());
  assert.deepEqual([e.message, e.retryAfter, e.daily], ['Quota', 34, false]);
  assert.ok(parseError(429, '{"error":{"message":"GenerateRequestsPerDayPerProject"}}', new Headers()).daily);
});

test('key combinations', () => {
  assert.deepEqual([parseKey('Enter').text, parseKey('ctrl+a').modifiers, parseKey('ctrl+a').text, parseKey('shift+a').key], ['\r', 2, undefined, 'A']);
  assert.equal(parseKey('+').key, '+');
  assert.throws(() => parseKey('Banana'));
});

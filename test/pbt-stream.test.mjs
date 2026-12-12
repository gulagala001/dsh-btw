import test from 'node:test';
import assert from 'node:assert/strict';
import { SideChatStore } from '../src/client/store.mjs';
import { MAX_ANSWER, MAX_HISTORY, MAX_QUESTION } from '../src/protocol.mjs';
import { sideMessages, answer } from '../src/context.mjs';

const call = (id, name) => ({ type: 'tool-call', id, name, arguments: '{}' });
const tool = id => ({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'done' }] });

// 0074bc52. A side request must not change the native snapshot. It needs
// exactly one placeholder for each unanswered occurrence in original order.
test('every completed subset leaves just the outstanding calls, including reused IDs', () => {
  for (let n = 1; n <= 6; n++) for (let mask = 0; mask < 2 ** n; mask++) {
    const calls = Array.from({ length: n }, (_, i) => call('c' + (i % 2), 'job_' + i));
    const source = [{ role: 'assistant', content: calls }], pending = calls.slice();
    for (let i = n - 1; i >= 0; i--) if (mask & (1 << i)) {
      source.push(tool(calls[i].id));
      pending.splice(pending.findIndex(item => item.id === calls[i].id), 1);
    }
    const copy = structuredClone(source);
    const messages = sideMessages(source, ' 新问题 ');
    assert.deepEqual(source, copy);
    source.forEach((row, i) => assert.equal(messages[i], row));
    const filled = messages.slice(source.length).filter(message => message.role === 'tool');
    assert.deepEqual(filled.map(msg => msg.toolCallId), pending.map(item => item.id));
    filled.forEach((message, i) => assert(message.content[0].text.startsWith(pending[i].name + ':')));
    assert.equal(messages.at(-1).content[0].text, '新问题');
  }
});

// 8371c74e, be613a80. Stale or repeated disposal cannot affect the next
// owner in this session or a different one using the same panel.
test('mount cleanup is session-specific, idempotent and tied to a single registration', () => {
  for (const same of [false, true]) for (const releaseEarly of [false, true]) {
    const store = new SideChatStore(), owner = {}, id = same ? 'a' : 'a:b';
    const stale = store.mount('a', owner);
    if (releaseEarly) stale();
    const live = store.mount(id, owner);
    store.open(id);
    stale(); stale();
    assert.deepEqual(store.active, { id, owner });
    assert.equal(store.owners.get(id).size, 1);
    live(); live();
    assert.equal(store.active, null);
    assert.equal(store.owners.size, 0);
    store.select(id, 0);
    assert.equal(store.get(id).selected, -1);
    store.dispose();
  }
});

const encoded = events => new TextEncoder().encode(events.map(event => JSON.stringify(event)).join('\n') + '\n');
async function settled(store, id) {
  if (!store.isBusy(id)) return;
  await new Promise(resolve => {
    const off = store.subscribe(() => { if (!store.isBusy(id)) { off(); resolve(); } });
  });
}

// 6a970de2, fed85019. The first terminal line wins. Incomplete, failed
// and truncated exchanges must not become the next question's evidence.
test('side chat preserves Unicode, terminal status and history across every byte split', { timeout: 15000 }, async () => {
  for (const last of [{ type: 'done' }, { type: 'done', truncated: true }, { type: 'error', error: 'failed' }, null]) {
    const wire = encoded([{ type: 'thinking' }, { type: 'text', text: '中文😀' }, { type: 'text', text: 'OK' },
      ...(last ? [last, { type: 'text', text: 'late' }] : [])]);
    for (let cut = 0; cut <= wire.length; cut++) {
      let history;
      const store = new SideChatStore(async (_, init) => {
        history = JSON.parse(init.body).history;
        return new Response(new ReadableStream({ start(controller) {
          for (const part of [wire.subarray(0, cut), wire.subarray(cut)]) if (part.length) controller.enqueue(part);
          controller.close();
        } }));
      });
      await store.ask('s', 'question'); await settled(store, 's');
      const current = store.get('s').entries[0];
      assert.equal(current.status, last?.type === 'done' ? 'done' : 'error');
      assert.equal(current.answer, '中文😀OK');
      assert.equal(current.thinking, false);
      await store.ask('s', 'next'); await settled(store, 's');
      assert.equal(history.length, last?.type === 'done' && !last.truncated ? 1 : 0);
      store.dispose();
    }
  }
});

test('one network chunk produces one visible answer update and completed history stays bounded', async () => {
  const wire = encoded([...Array.from({ length: 120 }, () => ({ type: 'text', text: 'x' })), { type: 'done' }]);
  const store = new SideChatStore(async () => new Response(wire));
  let changes = 0;
  store.subscribe(() => { changes++; });
  for (let i = 0; i < MAX_HISTORY + 2; i++) {
    const before = changes;
    await store.ask('s', String(i)); await settled(store, 's');
    assert(changes - before <= 3);
    assert.equal(store.get('s').entries.at(-1).answer, 'x'.repeat(120));
    assert.equal(store.get('s').entries.length, Math.min(i + 1, MAX_HISTORY));
  }
  store.dispose();
});

// 0da87338. Split boundaries cover both sides of every final code point.
test('side answer truncation never cuts a surrogate pair or includes a failed exchange', async () => {
  for (const suffix of ['', 'a', '😀', '😀xy']) for (let padding = 0; padding <= 3; padding++) for (let split = 0; split <= suffix.length; split++) {
    const prefix = 'a'.repeat(MAX_ANSWER - padding), emitted = [];
    const llm = { async *stream() {
      yield { type: 'text-delta', text: prefix };
      yield { type: 'text-delta', text: suffix.slice(0, split) };
      yield { type: 'text-delta', text: suffix.slice(split) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } };
    await answer(llm, {}, [], new AbortController().signal, event => emitted.push(event));
    const result = emitted.filter(item => item.type === 'text').map(item => item.text).join('');
    assert(result.length <= MAX_ANSWER && result.isWellFormed());
    const whole = prefix + suffix;
    const limit = whole.slice(0, MAX_ANSWER);
    assert.equal(result, limit.isWellFormed() ? limit : limit.slice(0, -1));
    assert.deepEqual(emitted.at(-1), { type: 'done', truncated: prefix.length + suffix.length > MAX_ANSWER });
  }
  assert.throws(() => sideMessages([], 'x'.repeat(MAX_QUESTION + 1)));
});

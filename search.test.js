import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { query } from './search.js';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

function archive(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);

  const addMessage = sqlite.prepare(`
    INSERT INTO messages(id, thread, sender, recipients, subject, date, box, snippet, blob)
    VALUES (?, 'thread', 'sender@example.test', 'recipient@example.test', ?, ?, ?, 'preview', 'private/body')
    ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, date = excluded.date, box = excluded.box
    RETURNING rowid
  `);
  const deleteIndex = sqlite.prepare('DELETE FROM fulltext WHERE rowid = ?');
  const index = sqlite.prepare('INSERT INTO fulltext(rowid, id, content) VALUES (?, ?, ?)');

  return {
    add(id, content, date = '2025-01-01', box = 'Inbox') {
      const { message_rowid: rowid } = addMessage.get(id, content, date, box);
      deleteIndex.run(rowid);
      index.run(rowid, id, content);
    },
    DB: {
      prepare(sql) {
        const statement = sqlite.prepare(sql);
        const execute = (params) => ({ run: () => ({ results: statement.all(...params).map((row) => ({ ...row })) }) });
        return { ...execute([]), bind: (...params) => execute(params) };
      },
      async batch(statements) {
        return statements.map((statement) => statement.run());
      },
    },
  };
}

test('keyword matches are literal and facets retain the other filter', async (t) => {
  const env = archive(t);
  env.add('first', 'Miranda budget - OR', '2024-12-31T23:59:59.999Z');
  env.add('second', 'Miranda budget - OR', '2025-01-01T00:00:00Z');
  env.add('third', 'Miranda budget - OR', '2025-02-01', 'Sent');
  env.add('fourth', 'Miranda schedule - OR', '2025-01-01');

  const result = await query(env, { q: 'Miranda "budget" - OR', year: 2025, box: 'Inbox' });
  assert.deepEqual(result.items, [{
    id: 'second', thread: 'thread', sender: 'sender@example.test', recipients: 'recipient@example.test',
    subject: 'Miranda budget - OR', date: '2025-01-01T00:00:00Z', box: 'Inbox', snippet: 'preview',
  }]);
  assert.deepEqual(result.years, [{ year: 2025, count: 1 }, { year: 2024, count: 1 }]);
  assert.deepEqual(result.boxes, [{ box: 'Inbox', count: 1 }, { box: 'Sent', count: 1 }]);
  assert.equal(result.more, false);
  assert.deepEqual(await query(env, { q: '"---"' }), { items: [], years: [], boxes: [], more: false });
});

test('empty query browses by descending date with stable pagination', async (t) => {
  const env = archive(t);
  for (let number = 31; number >= 1; number--) {
    env.add(String(number).padStart(2, '0'), 'Quarterly travel');
  }

  const first = await query(env, {});
  assert.equal(first.items.length, 30);
  assert.equal(first.items[0].id, '01');
  assert.equal(first.items[29].id, '30');
  assert.equal(first.more, true);

  const second = await query(env, { offset: 30 });
  assert.deepEqual(second.items.map(({ id }) => id), ['31']);
  assert.equal(second.more, false);
  assert.deepEqual(second.years, [{ year: 2025, count: 31 }]);
  await assert.rejects(query(env, { offset: -1 }), /Invalid offset/);
});

test('semantic results merge vector and keyword ranks and skip stale vector IDs', async (t) => {
  const env = archive(t);
  env.add('both', 'Quarterly travel schedule');
  env.add('keyword', 'Quarterly travel');
  env.add('vector', 'Itinerary for holiday');
  env.AI = { run: async (model, input) => {
    assert.equal(model, '@cf/baai/bge-base-en-v1.5');
    assert.deepEqual(input, { text: ['quarterly travel'] });
    return { data: [[0.1, 0.9]] };
  } };
  env.VECTORS = { query: async (vector, options) => {
    assert.deepEqual(vector, [0.1, 0.9]);
    assert.deepEqual(options, { topK: 100 });
    return { matches: [{ id: 'vector' }, { id: 'both' }, { id: 'deleted' }, { id: 'both' }] };
  } };

  const result = await query(env, { q: 'quarterly travel', mode: 'semantic' });
  assert.equal(result.items[0].id, 'both');
  assert.deepEqual(result.items.map(({ id }) => id).sort(), ['both', 'keyword', 'vector']);
  assert.deepEqual(result.years, [{ year: 2025, count: 3 }]);
});

test('ask expands search and falls back to keyword results when embeddings fail', async (t) => {
  const env = archive(t);
  env.add('expanded', 'Reimbursement report');
  const calls = [];
  env.AI = { run: async (model, input) => {
    calls.push({ model, input });
    if (model === '@cf/meta/llama-3.2-3b-instruct') return { response: 'reimbursement expense' };
    throw new Error('Embedding service unavailable');
  } };
  env.VECTORS = { query: async () => assert.fail('No embedding was available') };

  const result = await query(env, { q: 'Where is my travel refund?', mode: 'ask' });
  assert.deepEqual(result.items.map(({ id }) => id), ['expanded']);
  assert.equal(calls[0].input.messages[1].content, 'Where is my travel refund?');
  assert.deepEqual(calls[1].input.text, ['Where is my travel refund? reimbursement expense']);
});

test('reindexing a message replaces its old content in the contentless index', async (t) => {
  const env = archive(t);
  env.add('changed', 'Former subject');
  env.add('changed', 'Replacement subject');
  assert.deepEqual((await query(env, { q: 'former' })).items, []);
  assert.deepEqual((await query(env, { q: 'replacement' })).items.map(({ id }) => id), ['changed']);
});

test('quoted words must appear together and in order', async t => {
  const env = archive(t)
  env.add('a','one two two')
  env.add('b','two one two')
  const found = await query(env,{q:'"two two"'})
  assert.deepEqual(found.items.map(x=>x.id),['a'])
})

const PAGE_SIZE = 30;
const MAX_QUERY_LENGTH = 1000;
const VECTOR_LIMIT = 100;
const EMBEDDING_MODEL = '@cf/baai/bge-base-en-v1.5';
const EXPANSION_MODEL = '@cf/meta/llama-3.2-3b-instruct';
const METADATA = 'm.id, m.thread, m.sender, m.recipients, m.subject, m.date, m.box, m.snippet';

function terms(text, limit) {
  return [...new Set(text.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu))].slice(0, limit);
}

function matchExpression(words, operator) {
  return words.map((word) => `"${word}"`).join(` ${operator} `);
}

async function expandQuestion(ai, question) {
  if (!ai) return [];

  try {
    const result = await ai.run(EXPANSION_MODEL, {
      messages: [
        {
          role: 'system',
          content: 'Rewrite the user question as up to eight search keywords for a mail archive. Keep names, project names, and distinctive terms. Add synonyms only when useful. Return only keywords separated by spaces.',
        },
        { role: 'user', content: question },
      ],
      max_tokens: 64,
      temperature: 0.1,
    });
    return typeof result?.response === 'string' ? terms(result.response, 8) : [];
  } catch {
    return [];
  }
}

async function vectorIds(env, text) {
  if (!env.AI || !env.VECTORS) return [];

  try {
    const embedding = await env.AI.run(EMBEDDING_MODEL, { text: [text] });
    const vector = embedding?.data?.[0];
    if (!vector?.length) return [];

    const result = await env.VECTORS.query(vector, { topK: VECTOR_LIMIT });
    return [...new Set((result?.matches ?? []).map(({ id }) => id))];
  } catch {
    return [];
  }
}

function searchSource(match, ids) {
  if (ids.length) {
    // Reciprocal rank fusion combines the two rank orders without comparing their scores.
    const lexical = match
      ? 'SELECT rowid, row_number() OVER (ORDER BY rank, rowid) AS position FROM fulltext WHERE fulltext MATCH ?'
      : 'SELECT NULL AS rowid, NULL AS position WHERE 0';
    const params = match ? [match, JSON.stringify(ids)] : [JSON.stringify(ids)];
    return {
      cte: `WITH lexical AS (${lexical}),
        scores AS (
          SELECT rowid, 1.0 / (60 + position) AS relevance FROM lexical
          UNION ALL
          SELECT m.rowid, 1.0 / (61 + CAST(v.key AS INTEGER)) AS relevance
          FROM json_each(?) AS v JOIN messages AS m ON m.id = v.value
        ), ranked AS (
          SELECT rowid, SUM(relevance) AS relevance FROM scores GROUP BY rowid
        )`,
      from: 'FROM ranked JOIN messages AS m ON m.rowid = ranked.rowid',
      order: 'ranked.relevance DESC, ',
      params,
    };
  }

  if (match) {
    return {
      cte: '',
      from: 'FROM fulltext JOIN messages AS m ON m.rowid = fulltext.rowid',
      predicate: 'fulltext MATCH ?',
      order: 'fulltext.rank, ',
      params: [match],
    };
  }

  return { cte: '', from: 'FROM messages AS m', order: '', params: [] };
}

function statement(db, source, select, { year, box }, suffix = '', extraParams = []) {
  const params = [...source.params];
  const predicates = source.predicate ? [source.predicate] : [];
  if (year) {
    predicates.push('m.date >= ?');
    params.push(`${year}-01-01`);
    if (year !== '9999') {
      predicates.push('m.date < ?');
      const nextYear = String(Number(year) + 1).padStart(4, '0');
      params.push(`${nextYear}-01-01`);
    }
  }
  if (box) {
    predicates.push('m.box = ?');
    params.push(box);
  }

  const where = predicates.length ? `WHERE ${predicates.join(' AND ')}` : '';
  const prepared = db.prepare(`${source.cte} SELECT ${select} ${source.from} ${where} ${suffix}`);
  const bindings = params.concat(extraParams);
  return bindings.length ? prepared.bind(...bindings) : prepared;
}

export async function query(env, input = {}) {
  const q = (typeof input.q === 'string' ? input.q.trim() : '').slice(0, MAX_QUERY_LENGTH);
  const mode = input.mode ?? 'keyword';
  const yearInput = input.year == null ? '' : String(input.year);
  const box = input.box ?? '';
  const offset = input.offset ?? 0;
  if (!['keyword', 'semantic', 'ask'].includes(mode)) throw new TypeError('Invalid search mode');
  if (yearInput && !/^[0-9]{1,4}$/.test(yearInput)) throw new TypeError('Invalid year');
  if (typeof box !== 'string') throw new TypeError('Invalid box');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid offset');
  const year = yearInput && yearInput.padStart(4, '0');

  const units = q.match(/"[^"]+"|[\p{L}\p{N}]+/gu) ?? [];
  const phrases = units.slice(0,32).map(unit =>
    (unit.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')).filter(Boolean);
  const originalMatch = matchExpression(phrases, 'AND');
  const expansion = mode === 'ask' && q
    ? (typeof input.expansion === 'string' ? terms(input.expansion, 8) : await expandQuestion(env.AI, q))
    : [];
  const match = [originalMatch, matchExpression(expansion, 'OR')].filter(Boolean).join(' OR ');
  const ids = q && mode !== 'keyword'
    ? await vectorIds(env, [q, ...expansion].join(' '))
    : [];
  if (q && !match && !ids.length) return { items: [], years: [], boxes: [], more: false };

  const source = searchSource(match, ids);
  const [items, years, boxes] = await env.DB.batch([
    statement(env.DB, source, METADATA, { year, box },
      `ORDER BY ${source.order}m.date DESC, m.id LIMIT ? OFFSET ?`, [PAGE_SIZE + 1, offset]),
    statement(env.DB, source, 'CAST(substr(m.date, 1, 4) AS INTEGER) AS year, COUNT(*) AS count',
      { box }, 'GROUP BY 1 ORDER BY year DESC'),
    statement(env.DB, source, 'm.box AS box, COUNT(*) AS count',
      { year }, 'GROUP BY 1 ORDER BY count DESC, m.box'),
  ]);

  return {
    items: items.results.slice(0, PAGE_SIZE),
    years: years.results,
    boxes: boxes.results,
    ...(mode === 'ask' && { expansion: expansion.join(' ') }),
    more: items.results.length > PAGE_SIZE,
  };
}

import {createRemoteJWKSet, jwtVerify} from 'jose'
import {query} from './search.js'
import {r2, readBody} from './storage.js'

const keys = new Map()
export async function authorized(req, env) {
  const {ISSUER, AUDIENCE, OWNER} = env
  const token = req.headers.get('Cf-Access-Jwt-Assertion')
  if (!token || !OWNER || !AUDIENCE || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(ISSUER)) return false
  try {
    if (!keys.has(ISSUER)) keys.set(ISSUER, createRemoteJWKSet(new URL('/cdn-cgi/access/certs', ISSUER)))
    const {payload} = await jwtVerify(token, keys.get(ISSUER), {
      algorithms:['RS256'], issuer:ISSUER, audience:AUDIENCE, requiredClaims:['exp','sub','email']
    })
    return payload.type === 'app' && payload.email.toLowerCase() === OWNER.toLowerCase()
  } catch { return false }
}

function result(data, req) {
  if (req.headers.get('Accept') === 'application/x-ndjson') {
    return new Response(data.items.map(item => JSON.stringify(item)+'\n').join(''),
      {headers:{'Content-Type':'application/x-ndjson', 'X-More':String(data.more)}})
  }
  return Response.json(data)
}

export async function route(req, env) {
  const url = new URL(req.url)
  if (url.pathname === '/api/query' && req.method === 'POST') {
    if (req.headers.get('Content-Type')?.split(';')[0] !== 'application/json' ||
      (req.headers.has('Origin') && req.headers.get('Origin') !== url.origin)) return new Response(null,{status:403})
    if (Number(req.headers.get('Content-Length') ?? Infinity) > 8192) return new Response(null,{status:413})
    const input = await req.json().catch(()=>null)
    if (!input || typeof input !== 'object' || Array.isArray(input)) return new Response(null,{status:400})
    try { return result(await query(env,input),req) }
    catch (e) { if (e instanceof TypeError) return new Response(null,{status:400}); throw e }
  }
  if (req.method !== 'GET') return new Response(null,{status:405})
  const thread = /^\/api\/thread\/([a-zA-Z0-9_-]{1,128})$/.exec(url.pathname)
  if (thread) {
    let offset = Number(url.searchParams.get('offset') || 0)
    const focus = url.searchParams.get('focus')
    if (focus !== null) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(focus) || url.searchParams.has('offset'))
        return new Response(null,{status:400})
      // Use the thread/date/id index, including a deterministic tie-break for identical dates.
      const target = await env.DB.prepare(
        'SELECT (SELECT count(*) FROM messages m WHERE m.thread=t.thread AND (m.date,m.id)<(t.date,t.id)) AS position ' +
        'FROM messages t WHERE t.thread=? AND t.id=?'
      ).bind(thread[1],focus).first()
      if (!target) return new Response(null,{status:404})
      offset = Math.floor(target.position / 12) * 12
    }
    if (!Number.isSafeInteger(offset) || offset < 0) return new Response(null,{status:400})
    const {results} = await env.DB.prepare(
      'SELECT id,thread,sender,recipients,subject,date,box,snippet,blob FROM messages WHERE thread=? ORDER BY date,id LIMIT 13 OFFSET ?'
    ).bind(thread[1],offset).all()
    const items = []
    const store = r2(env.ARCHIVE)
    for (let i=0; i<Math.min(results.length,12); i+=4) {
      items.push(...await Promise.all(results.slice(i,i+4).map(async ({blob,...meta}) =>
        ({...meta,body:await readBody(store,blob)}))))
    }
    return result({items,offset,more:results.length>12},req)
  }
  if (url.pathname.startsWith('/api/')) return new Response(null,{status:404})
  return env.ASSETS.fetch(req)
}

export default {
  async fetch(req,env) {
    let res
    try {
      res = await authorized(req,env) ? await route(req,env) : new Response('Access required',{status:403})
    } catch { res = new Response('Archive unavailable',{status:503}) }
    const out = new Response(res.body,res)
    out.headers.set('Cache-Control','private, no-store')
    out.headers.set('Referrer-Policy','no-referrer')
    out.headers.set('X-Content-Type-Options','nosniff')
    out.headers.set('Content-Security-Policy',"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    return out
  }
}

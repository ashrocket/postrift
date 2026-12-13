import {test} from 'node:test'
import assert from 'node:assert/strict'
import {gzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import worker, {route} from './worker.js'
import {readBody} from './storage.js'

const digest = createHash('sha256').update('fixture').digest('hex')
const body = text => new Response(gzipSync(text)).body
test('assets and API fail closed without trusted Access settings', async () => {
  for (const path of ['/','/app.js','/api/thread/abc','/api/query']) {
    const res = await worker.fetch(new Request('https://example.test'+path,{
      headers:{'Cf-Access-Jwt-Assertion':'fake','Cf-Access-Authenticated-User-Email':'owner@example.test'}
    }),{})
    assert.equal(res.status,403)
    assert.match(res.headers.get('cache-control'),/no-store/)
  }
})
test('corrupt, missing, oversized and non-digest objects fail closed',async()=>{
  for (const stream of [body('corrupt'),null,body('x'.repeat(524289))])
    await assert.rejects(readBody({open:()=>stream},digest))
  await assert.rejects(readBody({},'../private'), /Invalid digest/)
})
test('thread pagination, no storage keys, NDJSON',async()=>{
  const env = {
    DB:{prepare:()=>({bind:(id,n)=>({all:()=>({results:Array.from({length:13-n},(_,i)=>({id:n+i,blob:digest}))})})})},
    ARCHIVE:{get:key=>{assert.equal(key,'text/'+digest+'.gz'); return {body:body('fixture')}}}
  }
  const url='https://example.test/api/thread/thread'
  const first = await (await route(new Request(url),env)).json()
  assert.equal(first.items.length,12)
  assert.equal(first.more,true)
  const last=await route(new Request(url+'?offset=12',{headers:{Accept:'application/x-ndjson'}}),env)
  assert.deepEqual(JSON.parse(await last.text()),{id:12,body:'fixture'})
  assert.equal(last.headers.get('X-More'),'false')
})

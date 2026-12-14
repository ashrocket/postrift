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

test('Access requires a signed, unexpired application token for this host and owner', async t => {
  const {generateKeyPair, exportJWK, SignJWT} = await import('jose')
  const {privateKey, publicKey} = await generateKeyPair('RS256')
  const env = {
    ISSUER:'https://fixture.cloudflareaccess.com', AUDIENCE:'fixture',
    OWNER:'owner@example.test', ASSETS:{fetch:()=>new Response('reader')}
  }
  const key = {...await exportJWK(publicKey), kid:'fixture', alg:'RS256'}
  t.mock.method(globalThis,'fetch', async url => {
    assert.equal(String(url),env.ISSUER+'/cdn-cgi/access/certs')
    return Response.json({keys:[key]})
  })
  async function status(overrides={}) {
    const token = await new SignJWT({
      sub:'test', email:env.OWNER, type:'app', aud:env.AUDIENCE, iss:env.ISSUER,
      exp:Math.floor(Date.now()/1000)+30, ...overrides
    }).setProtectedHeader({alg:'RS256',kid:'fixture'}).sign(privateKey)
    return (await worker.fetch(new Request('https://example.test/',{
      headers:{'Cf-Access-Jwt-Assertion':token}
    }),env)).status
  }
  assert.equal(await status(),200)
  for(const bad of [{email:'other@example.test'},{aud:'other'},{iss:'https://other.cloudflareaccess.com'},{exp:1},{type:'service'}])
    assert.equal(await status(bad),403)
})

test('opening a hit in a long thread respects date ties and thread boundaries',async t=>{
  const {DatabaseSync} = await import('node:sqlite')
  const {readFileSync} = await import('node:fs')
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'))
  const add=db.prepare("INSERT INTO messages(id,thread,date,blob,sender,recipients,subject,box,snippet) VALUES (?,'thread','2021-01-01',?,'','','','','')")
  for(let i=0;i<30;i++)add.run(String(i).padStart(2,'0'),digest)
  const env={
    DB:{prepare:sql=>({bind:(...args)=>({
      all:()=>({results:db.prepare(sql).all(...args)}),
      first:()=>db.prepare(sql).get(...args)
    })})},
    ARCHIVE:{get:()=>({body:body('fixture')})}
  }
  const read=path=>route(new Request('https://example.test/api/thread/'+path),env)
  const page=await (await read('thread?focus=22')).json()
  assert.equal(page.offset,12)
  assert.equal(page.items[10].id,'22')
  assert.equal(page.more,true)
  assert.equal((await read('other?focus=22')).status,404)
  assert.equal((await read('thread?focus=22&offset=0')).status,400)
})

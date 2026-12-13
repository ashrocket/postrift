// An adapter supplies open(key) -> ReadableStream<Uint8Array> | null.
// Each digest identifies exactly one independently compressed UTF-8 body.
export function r2(bucket) {
  return { async open(key) { return (await bucket.get(key))?.body ?? null } }
}

export async function readBody(store, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid digest')
  const input = await store.open('text/' + digest + '.gz')
  if (!input) throw Error('Missing object')
  const stream = input.pipeThrough(new DecompressionStream('gzip'))
  const reader = stream.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const {value, done} = await reader.read()
      if (done) break
      size += value.length
      if (size > 512 * 1024) throw Error('Body exceeds preview limit')
      chunks.push(value)
    }
  } finally { await reader.cancel() }
  const bytes = await new Blob(chunks).arrayBuffer()
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hex = Array.from(hash, x => x.toString(16).padStart(2,'0')).join('')
  if (hex !== digest) throw Error('Integrity failure')
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes)
}

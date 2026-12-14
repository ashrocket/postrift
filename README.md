# Postrift

Postrift is a read-only mail archive browser for Cloudflare Workers. Pick a year, narrow by mailbox, and follow a conversation without unpacking the whole collection. The same HTTP API supports other readers.

## What goes where

* R2 holds independent gzip streams at `text/<sha256>.gz`. A key hashes the decompressed UTF-8 preview. Identical previews share one object. Opening a page fetches at most twelve previews and verifies each hash. The preview limit is 512 KiB per message.
* D1 holds the catalog and a contentless SQLite FTS5 index. The FTS rowid equals `messages.message_rowid`. Use opaque, URL-safe message and conversation identifiers, stable UTC ISO dates and a single recipients display string. The browser displays plain text. A full-fidelity source archive and attachments belong in private storage outside the reader.
* Vectorize stores 768-dimensional cosine vectors keyed by message id. Use the same embedding model as search.js. Semantic search combines the top 100 vector candidates with keyword hits by reciprocal rank. Mailbox and year filters apply after candidate selection. Ask uses an LLM to expand a question into search terms. Semantic and Ask pass queries to Workers AI. Unavailable AI services leave lexical search usable.
* To add a storage backend, implement the asynchronous `open(key)` contract in storage.js and supply it in the thread route. It returns a byte stream or null. R2 is the included adapter.

## Run the reader

Use Node 22.18+ and Wrangler. Run `npm ci` and `npm test`. Copy wrangler.example.jsonc to wrangler.jsonc and set your private resource identifiers. Create a D1 database using schema.sql, a private R2 bucket, a Vectorize index and Workers AI binding. Supply a prebuilt archive matching the contract above. This project contains no mailbox connector or importer.

Create a Cloudflare Access self-hosted application covering the entire reader hostname. Allow only the archive owner. Set the following values using `wrangler secret put NAME`.

| Name | Value |
| --- | --- |
| ISSUER | Your https://TEAM.cloudflareaccess.com origin, without a trailing slash |
| AUDIENCE | The Access application audience tag |
| OWNER | The allowed sign-in email |

Run `wrangler deploy`. Keep run_worker_first on and preview URLs off. Check that unauthenticated requests to the site, static files and API are denied or redirected to Access. Test with the allowed account before connecting a real archive. Missing settings always deny access. Do not enable request body logging.

## Reader API

Send a valid Access session to the same origin. Use JSON bodies for searches to keep queries out of URLs.

* `POST /api/query` accepts `{"q":"\"blue hour\"","mode":"keyword","year":2020,"box":"Example","offset":0}`. Omit any filters to browse. Modes are keyword, semantic and ask. Responses contain items, years, boxes and more. Increment offset by the number of items returned, up to 30 per page. Reuse the expansion string on later Ask pages.
* `GET /api/thread/{thread}?offset=0` returns items in time order including body, and more. Repeat with the next offset while more is true. Pass `?focus={messageId}` instead of offset to open the page containing a specific hit. The response includes its starting offset.
* Set `Accept: application/x-ndjson` for one item per line and an X-More header. JSON includes the complete response envelope.

## Preservation

The reader has no write routes or backup bucket binding. Keep original messages, an independent copy, and a catalog of source identities and hashes outside this deployment. Validate recovery against original message hashes before retiring any source.

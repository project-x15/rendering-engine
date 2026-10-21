/**
 * Durable Object config store.
 *
 * Separate entry point: `@project-x15/rendering-engine/durable-object`.
 * Apps re-export the class from their Worker entry so wrangler (and celld)
 * can bind it. It is deliberately NOT exported from the package root — that
 * would make Node and Bun builds load a Worker-only module.
 *
 * Protocol (fetch style, no RPC: celld's RPC stub does not cross a node
 * boundary):
 *
 *   GET  /  -> 200 JSON value | 404 miss
 *   PUT  /  -> 204, body is the whole JSON document
 */

const MANIFEST_KEY = 'manifest'

// Stored as code units, not bytes. Worst case in UTF-8 is 3 bytes per code
// unit, so 512Ki units is <= 1.5MB — under the 2MB key+value cap that
// SQLite-backed Durable Objects enforce (verified 2026-10).
const CHUNK_UNITS = 512 * 1024

/** Storage surface this class uses. Values are always strings. */
interface DurableObjectStorageLike {
  get: (key: string) => Promise<string | undefined>
  put: (key: string, value: string) => Promise<void>
}

interface DurableObjectStateLike {
  storage: DurableObjectStorageLike
}

interface Manifest {
  chunks: number
}

/**
 * Split on code-unit boundaries, never mid surrogate pair: a lone half pair
 * does not survive the UTF-8 encoding of a storage write.
 */
function splitConfig(json: string): string[] {
  const parts: string[] = []
  let start = 0
  while (start < json.length) {
    let end = Math.min(start + CHUNK_UNITS, json.length)
    if (end < json.length) {
      const code = json.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end--
    }
    parts.push(json.slice(start, end))
    start = end
  }
  // Empty config still needs one chunk, otherwise the manifest points at
  // nothing and every read misses.
  if (parts.length === 0) parts.push('')
  return parts
}

function parseManifest(raw: string): Manifest | null {
  // SAFETY: manifest bytes are written by handlePut below as JSON.stringify
  // of a Manifest. A parse failure or an impossible chunk count is a miss.
  const parsed = JSON.parse(raw) as Partial<Manifest>
  const chunks = parsed.chunks
  if (chunks === undefined || !Number.isInteger(chunks) || chunks < 0) return null
  return { chunks }
}

export class ConfigDurableObject {
  private readonly storage: DurableObjectStorageLike

  constructor(state: DurableObjectStateLike) {
    this.storage = state.storage
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === 'PUT') return this.handlePut(await request.text())
    if (request.method === 'GET') return this.handleGet()
    return new Response('Method Not Allowed', { status: 405 })
  }

  private async handlePut(json: string): Promise<Response> {
    const chunks = splitConfig(json)
    for (let i = 0; i < chunks.length; i++) {
      await this.storage.put(`chunk:${i}`, chunks[i])
    }
    // Manifest last: a write torn mid-chunks is simply a miss, and a miss
    // falls through to the fetcher, which re-PUTs the whole document.
    await this.storage.put(MANIFEST_KEY, JSON.stringify({ chunks: chunks.length }))
    return new Response(null, { status: 204 })
  }

  private async handleGet(): Promise<Response> {
    const rawManifest = await this.storage.get(MANIFEST_KEY)
    if (rawManifest === undefined) return new Response('Not Found', { status: 404 })
    const manifest = parseManifest(rawManifest)
    if (manifest === null) return new Response('Not Found', { status: 404 })

    const parts: string[] = []
    for (let i = 0; i < manifest.chunks; i++) {
      const part = await this.storage.get(`chunk:${i}`)
      if (part === undefined) return new Response('Not Found', { status: 404 })
      parts.push(part)
    }
    return new Response(parts.join(''), {
      headers: { 'Content-Type': 'application/json' },
    })
  }
}

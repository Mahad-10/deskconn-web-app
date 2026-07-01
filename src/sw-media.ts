// Service Worker for byte-range media streaming.
// Registered at scope '/_media/' so it intercepts <video src="/_media/{id}"> requests.
//
// The main page registers a session via a 'register' message, then the SW
// asks for each range via the MessageChannel and the main page fulfills it
// by calling the WAMP file.stream procedure.

export type {}

type SWActivateEvent = { waitUntil(p: Promise<unknown>): void }
type SWFetchEvent = { request: Request; respondWith(r: Promise<Response>): void }
type SWMessageEvent = { data: Record<string, unknown> | null; ports: readonly MessagePort[] }
type SWScope = {
  clients: { claim(): Promise<void> }
  addEventListener(type: 'activate', listener: (event: SWActivateEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: SWFetchEvent) => void): void
  addEventListener(type: 'message', listener: (event: SWMessageEvent) => void): void
}

const sw = self as unknown as SWScope

interface MediaEntry {
  port: MessagePort
  fileSize: number
  mimeType: string
  pending: Map<string, { resolve: (buf: ArrayBuffer) => void; reject: (err: Error) => void }>
}

const sessions = new Map<string, MediaEntry>()

sw.addEventListener('activate', (event) => {
  event.waitUntil(sw.clients.claim())
})

sw.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  const id = url.pathname.slice('/_media/'.length)
  if (!id) return

  const entry = sessions.get(id)
  if (!entry) {
    event.respondWith(Promise.resolve(new Response(null, { status: 404 })))
    return
  }

  const rangeHeader = event.request.headers.get('Range') ?? ''
  let start = 0
  let end = entry.fileSize - 1
  const m = rangeHeader.match(/bytes=(\d+)-(\d*)/)
  if (m) {
    start = parseInt(m[1], 10)
    if (m[2]) end = parseInt(m[2], 10)
  }
  end = Math.min(end, entry.fileSize - 1)

  const rid = `${Date.now()}-${Math.random().toString(36).slice(2)}`

  event.respondWith(
    new Promise<Response>((resolve, reject) => {
      entry.pending.set(rid, {
        resolve(buf) {
          const actualEnd = start + buf.byteLength - 1
          resolve(
            new Response(buf, {
              status: 206,
              headers: {
                'Content-Type': entry.mimeType,
                'Content-Range': `bytes ${start}-${actualEnd}/${entry.fileSize}`,
                'Content-Length': String(buf.byteLength),
                'Accept-Ranges': 'bytes',
              },
            }),
          )
        },
        reject,
      })
      entry.port.postMessage({ type: 'range', rid, start, end })
    }),
  )
})

sw.addEventListener('message', (event) => {
  const { data, ports } = event
  if (!data || data.type !== 'register') return

  const port = ports[0] as MessagePort
  if (!port) return

  const id = data.id as string
  const entry: MediaEntry = {
    port,
    fileSize: data.fileSize as number,
    mimeType: data.mimeType as string,
    pending: new Map(),
  }
  sessions.set(id, entry)

  port.onmessage = (e) => {
    const msg = (e.data ?? {}) as Record<string, unknown>
    const rid = msg.rid as string

    if (msg.type === 'data') {
      const p = entry.pending.get(rid)
      if (p) { entry.pending.delete(rid); p.resolve(msg.buf as ArrayBuffer) }
    } else if (msg.type === 'error') {
      const p = entry.pending.get(rid)
      if (p) { entry.pending.delete(rid); p.reject(new Error((msg.msg as string) || 'range fetch failed')) }
    } else if (msg.type === 'close') {
      for (const p of entry.pending.values()) p.reject(new Error('session closed'))
      entry.pending.clear()
      sessions.delete(id)
      port.close()
    }
  }
  port.start()
})

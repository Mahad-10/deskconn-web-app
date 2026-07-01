export type {}

type SWInstallEvent = { waitUntil(p: Promise<unknown>): void }
type SWActivateEvent = { waitUntil(p: Promise<unknown>): void }
type SWFetchEvent = { request: Request; respondWith(r: Promise<Response>): void }
type SWMessageEvent = { data: Record<string, unknown> | null; ports: readonly MessagePort[] }
type SWScope = {
  skipWaiting(): Promise<void>
  clients: { claim(): Promise<void> }
  addEventListener(type: 'install', listener: (event: SWInstallEvent) => void): void
  addEventListener(type: 'activate', listener: (event: SWActivateEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: SWFetchEvent) => void): void
  addEventListener(type: 'message', listener: (event: SWMessageEvent) => void): void
}

interface DownloadEntry {
  download: DownloadData | null
  responseReady: Promise<void>
  resolveResponse: () => void
  responseResolved: boolean
}

interface DownloadData {
  stream: ReadableStream<Uint8Array>
  filename: string
  size: number
}

interface MediaEntry {
  port: MessagePort
  fileSize: number
  mimeType: string
  pending: Map<string, { resolve: (buf: ArrayBuffer) => void; reject: (err: Error) => void }>
}

const sw = self as unknown as SWScope

const pending = new Map<string, DownloadEntry>()
const mediaSessions = new Map<string, MediaEntry>()
// Resolvers waiting for a media session to be registered (fetch/register race).
const mediaSessionWaiters = new Map<string, Array<() => void>>()

function waitForMediaSession(id: string): Promise<MediaEntry | undefined> {
  const existing = mediaSessions.get(id)
  if (existing) return Promise.resolve(existing)
  return new Promise<MediaEntry | undefined>((resolve) => {
    const timer = setTimeout(() => {
      const list = mediaSessionWaiters.get(id)
      if (list) {
        const idx = list.indexOf(notify)
        if (idx !== -1) list.splice(idx, 1)
        if (list.length === 0) mediaSessionWaiters.delete(id)
      }
      resolve(undefined)
    }, 2000)
    const notify = () => { clearTimeout(timer); resolve(mediaSessions.get(id)) }
    const list = mediaSessionWaiters.get(id) ?? []
    list.push(notify)
    mediaSessionWaiters.set(id, list)
  })
}

function ensurePending(id: string): DownloadEntry {
  let entry = pending.get(id)
  if (entry) return entry

  let resolveResponse!: () => void
  const responseReady = new Promise<void>((resolve) => { resolveResponse = resolve })

  entry = { download: null, responseReady, resolveResponse, responseResolved: false }
  pending.set(id, entry)
  return entry
}

sw.addEventListener('install', (event) => {
  event.waitUntil(sw.skipWaiting())
})

sw.addEventListener('activate', (event) => {
  event.waitUntil(sw.clients.claim())
})

sw.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)

  if (url.pathname.startsWith('/_media/')) {
    const id = url.pathname.slice('/_media/'.length)
    event.respondWith((async () => {
      const entry = await waitForMediaSession(id)
      if (!entry) return new Response(null, { status: 404 })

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
      return new Promise<Response>((resolve, reject) => {
        entry.pending.set(rid, {
          resolve(buf) {
            const actualEnd = start + buf.byteLength - 1
            resolve(new Response(buf, {
              status: 206,
              headers: {
                'Content-Type': entry.mimeType,
                'Content-Range': `bytes ${start}-${actualEnd}/${entry.fileSize}`,
                'Content-Length': String(buf.byteLength),
                'Accept-Ranges': 'bytes',
              },
            }))
          },
          reject,
        })
        entry.port.postMessage({ type: 'range', rid, start, end })
      })
    })())
    return
  }

  if (!url.pathname.startsWith('/_dl/')) return
  const id = url.pathname.slice(5)
  const entry = ensurePending(id)
  event.respondWith((async () => {
    await entry.responseReady
    const download = entry.download
    if (!download) return Response.error()
    pending.delete(id)
    return new Response(download.stream, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(download.filename)}`,
        ...(download.size > 0 ? { 'Content-Length': String(download.size) } : {}),
      },
    })
  })())
})

sw.addEventListener('message', (event) => {
  if (event.data?.type === 'ping') return

  if (event.data?.type === 'media-register') {
    const port = event.ports[0] as MessagePort
    if (!port) return
    const id = event.data.id as string
    const entry: MediaEntry = {
      port,
      fileSize: event.data.fileSize as number,
      mimeType: event.data.mimeType as string,
      pending: new Map(),
    }
    mediaSessions.set(id, entry)
    const waiters = mediaSessionWaiters.get(id)
    if (waiters) { mediaSessionWaiters.delete(id); for (const w of waiters) w() }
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
        mediaSessions.delete(id)
        port.close()
      }
    }
    port.start()
    return
  }

  if (event.data?.type !== 'download') return
  const entry = ensurePending(event.data.id as string)
  const maybePort = event.ports[0]
  if (!maybePort) return
  const port: MessagePort = maybePort

  const queuedChunks: Uint8Array[] = []
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
  let streamCancelled = false
  let closeRequested = false
  let pullRequested = false

  function resolveResponseIfNeeded() {
    if (entry.responseResolved) return
    entry.responseResolved = true
    entry.resolveResponse()
  }

  function requestNextChunkIfNeeded() {
    if (streamCancelled || closeRequested || !streamController || pullRequested) return
    if ((streamController.desiredSize ?? 0) <= 0) return
    if (queuedChunks.length > 0) return
    pullRequested = true
    port.postMessage({ type: 'pull' })
  }

  function flushQueuedChunks() {
    if (!streamController || streamCancelled) return
    while (queuedChunks.length > 0 && (streamController.desiredSize ?? 0) > 0) {
      streamController.enqueue(queuedChunks.shift()!)
    }
    if (closeRequested && queuedChunks.length === 0) {
      streamCancelled = true
      closeRequested = false
      streamController.close()
      port.close()
      return
    }
    requestNextChunkIfNeeded()
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller
      port.addEventListener('message', (messageEvent) => {
        const data = messageEvent.data ?? {}
        if (data.type === 'meta') {
          if (typeof data.filename === 'string' && data.filename) {
            entry.download!.filename = data.filename as string
          }
          if (typeof data.size === 'number' && Number.isFinite(data.size) && data.size > 0) {
            entry.download!.size = data.size as number
          }
          resolveResponseIfNeeded()
          return
        }
        if (data.type === 'chunk' && data.chunk instanceof ArrayBuffer) {
          pullRequested = false
          resolveResponseIfNeeded()
          queuedChunks.push(new Uint8Array(data.chunk as ArrayBuffer))
          flushQueuedChunks()
          return
        }
        if (data.type === 'close') {
          closeRequested = true
          resolveResponseIfNeeded()
          flushQueuedChunks()
          return
        }
        if (data.type === 'error') {
          streamCancelled = true
          resolveResponseIfNeeded()
          controller.error(new Error((data.message as string) || 'Download failed'))
          port.close()
        }
      })
      port.start()
      requestNextChunkIfNeeded()
    },
    pull() {
      flushQueuedChunks()
    },
    cancel() {
      streamCancelled = true
      port.close()
    },
  })

  entry.download = { stream, filename: event.data.filename as string, size: 0 }
})

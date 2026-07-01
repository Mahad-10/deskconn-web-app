import type { Session } from 'xconn'
import { getRTCConnection } from '@/utils/rtcConnections'
import { getFilePreviewType } from '@/utils/fileTypes'

const ProcedureFileStreamTrack       = 'io.xconn.deskconn.deskconnd.file.stream.track'
const ProcedureFileStreamTrackAnswer = 'io.xconn.deskconn.deskconnd.file.stream.track.answer'
const ProcedureFileStreamStop        = 'io.xconn.deskconn.deskconnd.file.stream.stop'

export interface MediaSrc {
  /** Live MediaStream — use as <video>.srcObject or <audio>.srcObject. */
  stream: MediaStream
  /** Total file duration in seconds, from ffprobe. 0 if unavailable. */
  duration: number
  /** Call when the media element is unmounted to stop the server-side stream. */
  close(): void
}

/**
 * createMediaSrc starts server-side WebRTC track streaming for a file and
 * returns the resulting MediaStream.
 *
 * Flow:
 *  1. session.callProgress(ProcedureFileStreamTrack) — server adds tracks,
 *     creates an SDP offer, sends it as a progress result.
 *  2. Client handles the offer: setRemoteDescription → createAnswer →
 *     setLocalDescription → calls ProcedureFileStreamTrackAnswer with answer.
 *  3. Server applies the answer; startRTPSenders fires; RTP begins.
 *  4. ontrack fires with the new video/audio tracks.
 *  5. Server sends the final result; we assemble and return the MediaStream.
 */
export async function createMediaSrc(
  session: Session,
  remotePath: string,
): Promise<MediaSrc> {
  const pc = getRTCConnection(session)
  if (!pc) {
    throw new Error('No WebRTC connection found for this session. Is this a P2P session?')
  }

  const pt = getFilePreviewType(remotePath.split('/').pop() ?? remotePath)
  const isVideo = pt === 'video'
  const needed = isVideo ? 2 : 1
  const stream = new MediaStream()
  let closed = false
  const trackKinds = new Set<string>()
  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const timeout = window.setTimeout(() => {
    rejectReady(new Error(`Timed out waiting for ${needed} media track(s)`))
  }, 15000)

  console.log(`[mediaStream] createMediaSrc path=${remotePath} isVideo=${isVideo}`)
  console.log(`[mediaStream] PC state=${pc.connectionState} signalingState=${pc.signalingState}`)
  console.log(`[mediaStream] transceivers before call:`,
    pc.getTransceivers().map(t => `${t.kind}/${t.direction}/sender=${t.sender != null}`))

  const ontrack = (e: RTCTrackEvent) => {
    console.log(`[mediaStream] ontrack: kind=${e.track.kind} id=${e.track.id} state=${e.track.readyState}`)
    if (closed) {
      return
    }
    e.track.addEventListener('mute', () => {
      console.warn(`[mediaStream] track muted: kind=${e.track.kind} id=${e.track.id} state=${e.track.readyState}`)
    })
    e.track.addEventListener('unmute', () => {
      console.warn(`[mediaStream] track unmuted: kind=${e.track.kind} id=${e.track.id} state=${e.track.readyState}`)
    })
    e.track.addEventListener('ended', () => {
      console.warn(`[mediaStream] track ended: kind=${e.track.kind} id=${e.track.id} state=${e.track.readyState}`)
    })
    if (!trackKinds.has(e.track.kind)) {
      trackKinds.add(e.track.kind)
      stream.addTrack(e.track)
    }
    if (stream.getTracks().length >= needed) {
      window.clearTimeout(timeout)
      console.log('[mediaStream] required media tracks attached to stream')
      resolveReady()
    }
  }
  pc.addEventListener('track', ontrack)

  let fileDuration = 0

  const negotiationPromise = (async () => {
    // Use callProgress so the server can send the renegotiation SDP offer
    // as a progress result before sending the final response.
    console.log('[mediaStream] calling ProcedureFileStreamTrack with callProgress')
    let progressResult
    try {
      progressResult = await session.callProgress(ProcedureFileStreamTrack, [remotePath])
    } catch (err) {
      console.error('[mediaStream] error starting ProcedureFileStreamTrack:', err)
      window.clearTimeout(timeout)
      rejectReady(err instanceof Error ? err : new Error('Failed to start media stream'))
      return
    }

    try {
      for await (const result of progressResult.receive()) {
        const offerJSON = result.args?.[0]
        if (typeof offerJSON !== 'string') {
          // Final result — read duration from kwargs if provided.
          const d = (result.kwargs as Record<string, unknown> | undefined)?.duration
          if (typeof d === 'number' && d > 0) {
            fileDuration = d
            console.log('[mediaStream] file duration from server:', fileDuration, 's')
          }
          console.log('[mediaStream] received final result from ProcedureFileStreamTrack')
          continue
        }

        // Progress result: SDP offer from server
        console.log('[mediaStream] received renegotiation offer from server')
        const offer = JSON.parse(offerJSON) as RTCSessionDescriptionInit
        console.log('[mediaStream] offer type:', offer.type, 'sdp length:', offer.sdp?.length)

        await pc.setRemoteDescription(offer)
        console.log('[mediaStream] setRemoteDescription done, signalingState=', pc.signalingState)

        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        console.log('[mediaStream] setLocalDescription done, signalingState=', pc.signalingState)

        console.log('[mediaStream] sending answer to server')
        await session.call(ProcedureFileStreamTrackAnswer, [JSON.stringify(pc.localDescription)])
        console.log('[mediaStream] answer sent')
      }
    } catch (err) {
      console.error('[mediaStream] error during callProgress / renegotiation:', err)
      window.clearTimeout(timeout)
      rejectReady(err instanceof Error ? err : new Error('Failed to negotiate media stream'))
    }
  })()

  await readyPromise
  await negotiationPromise

  console.log('[mediaStream] MediaStream created, active=', stream.active,
    'tracks=', stream.getTracks().map(t => `${t.kind}/${t.readyState}`))

  return {
    stream,
    duration: fileDuration,
    close() {
      closed = true
      window.clearTimeout(timeout)
      pc.removeEventListener('track', ontrack)
      session.call(ProcedureFileStreamStop, []).catch(() => {})
    },
  }
}

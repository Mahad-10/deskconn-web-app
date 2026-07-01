// rtcConnections.ts
// Associates a WAMP session ID with its underlying RTCPeerConnection.
// Keyed by numeric session ID (session.details.sessionID) so it survives Vue's Proxy wrapping.

import type { Session } from 'xconn'

const store = new Map<number, RTCPeerConnection>()

export function storeRTCConnection(session: Session, connection: RTCPeerConnection): void {
  const id = session.details.sessionID
  store.set(id, connection)
  session.onDisconnect(async () => { store.delete(id) })
}

export function getRTCConnection(session: Session): RTCPeerConnection | undefined {
  return store.get(session.details.sessionID)
}

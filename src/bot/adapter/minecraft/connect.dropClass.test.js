// 261111: the allowlisted class of a connection drop for session telemetry.
import { describe, it, expect } from 'vitest'
import { dropClassFor } from './connect.js'

describe('dropClassFor', () => {
  it('names the transport reason, and a kick wins', () => {
    expect(dropClassFor('socketClosed', null)).toBe('socket')
    expect(dropClassFor('keepAliveError', null)).toBe('keepalive')
    expect(dropClassFor('read ECONNRESET', null)).toBe('reset')
    expect(dropClassFor('something else', null)).toBe('other')
    expect(dropClassFor(undefined, null)).toBe('other')
    expect(dropClassFor('socketClosed', 'timeout')).toBe('kick')
  })

  // 261205: nmp ends a reset socket with a bare 'socketClosed' after an
  // 'error' event, so the error code is what tells a reset from a clean close.
  it('a socketClosed end after a reset error is a reset', () => {
    expect(dropClassFor('socketClosed', null, 'ECONNRESET')).toBe('reset')
    expect(dropClassFor('socketClosed', null, 'ECONNABORTED')).toBe('reset')
    expect(dropClassFor('socketClosed', null, 'EPIPE')).toBe('reset')
    expect(dropClassFor('socketClosed', null, 'ERR_SOMETHING')).toBe('socket')
    expect(dropClassFor('socketClosed', null, null)).toBe('socket')
    expect(dropClassFor('keepAliveError', null, 'ECONNRESET')).toBe('keepalive')
    expect(dropClassFor('socketClosed', 'server_shutdown', 'ECONNRESET')).toBe('kick')
  })
})

import { createHash } from 'node:crypto'

// Historical links are lookup keys only. Keep neither an active legacy locator nor a
// readable path in the catalog; an exact match is still required after extracting the ID.
export function addressKey(path) {
  const normalized = path.trim().replaceAll('\\', '/').replace(/\/{2,}/g, '/').toLowerCase().normalize('NFC')
  return createHash('sha256').update(normalized).digest('hex')
}

export function legacyAddress(ref) {
  const match = /(?:^|\/)([a-f0-9]{64})\/[^/]+[.]md$/i.exec(ref.replaceAll('\\', '/'))
  return match && { id: match[1].toLowerCase(), key: addressKey(ref) }
}

import { createHash } from 'node:crypto'

// Historical links are lookup keys only. Keep neither an active legacy locator nor a
// readable path in the catalog; an exact match is still required after extracting the ID.
export function addressKey(path) {
  const normalized = path.trim().replaceAll('\\', '/').replace(/\/{2,}/g, '/').toLowerCase().normalize('NFC')
  return createHash('sha256').update(normalized).digest('hex')
}

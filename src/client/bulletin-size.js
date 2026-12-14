import { isHex } from './inks.js'

// Only local display preferences; no task data or host configuration is stored here.
export const DEFAULT_BULLETIN_SIZE = Object.freeze({ width: 100, height: 360 })
export const BULLETIN_SIZE_LIMITS = Object.freeze({
  width: { min: 50, max: 100, step: 5 }, height: { min: 160, max: 600, step: 10 },
})
const storageKey = roomId => `tak-bot:bulletin-size:${encodeURIComponent(roomId)}`

const collapsedKey = roomId => 'tak-bot:bulletin-collapsed:' + encodeURIComponent(roomId)

export function readBulletinCollapsed(roomId, storage) {
  if (!roomId) return false
  try { return (storage ?? globalThis.localStorage)?.getItem(collapsedKey(roomId)) === '1' }
  catch { return false }
}

export function saveBulletinCollapsed(roomId, collapsed, storage) {
  if (roomId) {
    try {
      const target = storage ?? globalThis.localStorage
      if (collapsed) target?.setItem(collapsedKey(roomId), '1')
      else target?.removeItem(collapsedKey(roomId))
    } catch { /* the current window still toggles when storage is unavailable */ }
  }
  return collapsed
}

const backgroundKey = roomId => 'tak-bot:bulletin-background:' + encodeURIComponent(roomId)

export function readBulletinBackground(roomId, storage) {
  if (!roomId) return null
  try {
    const value = (storage ?? globalThis.localStorage)?.getItem(backgroundKey(roomId))
    return isHex(value) ? value.toLowerCase() : null
  } catch { return null }
}

export function saveBulletinBackground(roomId, value, storage) {
  const color = isHex(value) ? value.toLowerCase() : null
  if (roomId) {
    try {
      const target = storage ?? globalThis.localStorage
      if (color) target?.setItem(backgroundKey(roomId), color)
      else target?.removeItem(backgroundKey(roomId))
    } catch { /* the current window still applies the color when storage is unavailable */ }
  }
  return color
}

export function normalizeBulletinSize(value) {
  const size = {}
  for (const key of ['width', 'height']) {
    const { min, max, step } = BULLETIN_SIZE_LIMITS[key]
    const number = value?.[key]
    size[key] = typeof number === 'number' && Number.isFinite(number)
      ? Math.min(max, Math.max(min, Math.round(number / step) * step)) : DEFAULT_BULLETIN_SIZE[key]
  }
  return size
}

export function readBulletinSize(roomId, storage) {
  if (!roomId) return { ...DEFAULT_BULLETIN_SIZE }
  try { return normalizeBulletinSize(JSON.parse((storage ?? globalThis.localStorage)?.getItem(storageKey(roomId)) ?? 'null')) }
  catch { return { ...DEFAULT_BULLETIN_SIZE } }
}

export function saveBulletinSize(roomId, value, storage) {
  const size = normalizeBulletinSize(value)
  if (roomId) {
    try {
      const target = storage ?? globalThis.localStorage
      if (size.width === DEFAULT_BULLETIN_SIZE.width && size.height === DEFAULT_BULLETIN_SIZE.height) target?.removeItem(storageKey(roomId))
      else target?.setItem(storageKey(roomId), JSON.stringify(size))
    } catch { /* the current window still resizes when storage is unavailable */ }
  }
  return size
}

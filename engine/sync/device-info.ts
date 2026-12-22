import type { SyncDevicePlatform } from '../../core/sync-types'

/**
 * Local, permission-free device labels for presence chunks.
 *
 * Reads only the already-exposed `navigator.userAgent` /
 * `navigator.userAgentData` fields (never high-entropy values or any
 * permission-gated fingerprinting API) and falls back safely to
 * `Browser` / `unknown` when the runtime has no navigator.
 */

export interface DefaultDeviceInfo {
  readonly name: string
  readonly platform: SyncDevicePlatform
}

export const MIN_DEVICE_ID_LENGTH = 8
export const MAX_DEVICE_ID_LENGTH = 128
export const MAX_DEVICE_NAME_LENGTH = 64
export const MAX_DEPARTED_DEVICES = 50
const MAX_TIMESTAMP_LENGTH = 64
const SAFE_DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DEVICE_NAME_CONTROL_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

/**
 * Reject reserved `Object.prototype` keys so untrusted map keys can never
 * collide with inherited properties or trigger `[[Prototype]]` replacement.
 */
export function isSafeMapKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (RESERVED_KEYS.has(value)) return false
  if (Object.prototype.hasOwnProperty.call(Object.prototype, value)) return false
  return true
}

/**
 * Validate a device ID format AND reject reserved `Object.prototype` keys.
 */
export function isSafeDeviceId(value: unknown): value is string {
  return isSafeMapKey(value) && SAFE_DEVICE_ID_RE.test(value)
}

/**
 * Bound departed (`leftAt !== null`) tombstones stored in `ppd-sync` so an
 * insider peer cannot grow `devices` without bound while keeping all active
 * peers intact.
 */
export function pruneDepartedDevices<T extends { readonly deviceId: string; readonly lastActiveAt: string; readonly leftAt: string | null }>(
  devices: Readonly<Record<string, T>>,
  currentDeviceId: string,
  maxDeparted: number = MAX_DEPARTED_DEVICES,
): Record<string, T> {
  const out: Record<string, T> = Object.create(null)
  const departed: T[] = []
  for (const [id, record] of Object.entries(devices)) {
    if (!isSafeDeviceId(id)) continue
    if (id === currentDeviceId || record.leftAt === null) {
      out[id] = record
    } else {
      departed.push(record)
    }
  }
  if (departed.length > maxDeparted) {
    departed.sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt))
  }
  const keepCount = Math.min(departed.length, maxDeparted)
  for (let i = 0; i < keepCount; i += 1) {
    const rec = departed[i]!
    out[rec.deviceId] = rec
  }
  return out
}

export function parseDevicePlatform(value: unknown): SyncDevicePlatform | null {
  return value === 'desktop' || value === 'mobile' || value === 'tablet' || value === 'unknown'
    ? value
    : null
}

export function parseBoundedTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TIMESTAMP_LENGTH) {
    return null
  }
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString()
}

function browserFrom(ua: string, brands: string): string | null {
  if (/\bEdg(?:e|A|iOS)?\//.test(ua) || /Microsoft Edge/i.test(brands)) return 'Edge'
  if (/\bOPR\//.test(ua) || /\bOpera\b/i.test(brands)) return 'Opera'
  if (/\b(?:Firefox|FxiOS)\//.test(ua) || /\bFirefox\b/i.test(brands)) return 'Firefox'
  if (/\b(?:Chrome|CriOS)\//.test(ua) || /\bGoogle Chrome\b/i.test(brands)) return 'Chrome'
  if (/\bSafari\//.test(ua)) return 'Safari'
  if (/\bChromium\b/i.test(brands)) return 'Chromium'
  return null
}

function osFrom(
  ua: string,
  platformHint: string,
): { readonly label: string; readonly platform: SyncDevicePlatform } | null {
  const hint = platformHint.toLowerCase()
  if (/iphone/i.test(ua)) return { label: 'iPhone', platform: 'mobile' }
  if (/ipad/i.test(ua)) return { label: 'iPad', platform: 'tablet' }
  if (/ipod/i.test(ua)) return { label: 'iPod touch', platform: 'mobile' }
  if (/android/i.test(ua) || hint.includes('android')) {
    const tablet = /android/i.test(ua)
      ? !/Mobile/i.test(ua)
      : hint.includes('tablet')
    return { label: 'Android', platform: tablet ? 'tablet' : 'mobile' }
  }
  if (hint === 'ios' || hint === 'iphone') return { label: 'iOS', platform: 'mobile' }
  if (/windows/i.test(ua) || /\bwin/i.test(hint)) return { label: 'Windows', platform: 'desktop' }
  if (/cros/i.test(ua) || hint.includes('chromeos') || hint.includes('chrome os')) {
    return { label: 'ChromeOS', platform: 'desktop' }
  }
  if (/macintosh|mac os x/i.test(ua) || hint.includes('mac')) {
    return { label: 'macOS', platform: 'desktop' }
  }
  if (/linux/i.test(ua) || hint.includes('linux')) return { label: 'Linux', platform: 'desktop' }
  return null
}

export function defaultDeviceInfo(): DefaultDeviceInfo {
  const nav =
    typeof navigator === 'undefined'
      ? undefined
      : (navigator as Navigator & {
          readonly userAgentData?: {
            readonly platform?: unknown
            readonly brands?: ReadonlyArray<{ readonly brand?: unknown }>
          }
        })
  const ua = typeof nav?.userAgent === 'string' ? nav.userAgent : ''
  const platformHint =
    typeof nav?.userAgentData?.platform === 'string' ? nav.userAgentData.platform : ''
  const brands = Array.isArray(nav?.userAgentData?.brands)
    ? nav!.userAgentData!.brands!.map((item) =>
        typeof item?.brand === 'string' ? item.brand : '',
      ).join(' ')
    : ''

  if (ua === '' && platformHint === '' && brands === '') {
    return { name: 'Browser', platform: 'unknown' }
  }

  const browser = browserFrom(ua, brands)
  const os = osFrom(ua, platformHint)
  const platform = os?.platform ?? 'unknown'

  if (browser === null && os === null) {
    return { name: 'Browser', platform: 'unknown' }
  }
  const name =
    browser !== null && os !== null
      ? `${browser} on ${os.label}`
      : (browser ?? `Browser on ${os!.label}`)
  return {
    name: sanitizeDeviceName(name) || 'Browser',
    platform,
  }
}

export function sanitizeDeviceName(raw: string): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw
    .replace(DEVICE_NAME_CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned === '') return ''
  return Array.from(cleaned).slice(0, MAX_DEVICE_NAME_LENGTH).join('').trim()
}

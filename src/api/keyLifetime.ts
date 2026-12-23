import { getEnvironment } from '../environment'

/**
 * Default expiry for a newly created API key, from API_KEY_DEFAULT_LIFETIME_DAYS.
 *
 * `null` means the key does not expire, which is what an unset, empty or `0`
 * value gives: a key must not stop working on a date nobody chose. Any other
 * value that is not a whole number of days is an error, never "no expiry".
 */
export function defaultKeyExpiry(now: Date = new Date()): Date | null {
  const raw = getEnvironment().API_KEY_DEFAULT_LIFETIME_DAYS?.trim()
  if (!raw) return null
  if (!/^\d+$/.test(raw) || Number(raw) > 36500) {
    throw new Error('API_KEY_DEFAULT_LIFETIME_DAYS must be a whole number of days from 0 to 36500')
  }
  const days = Number(raw)
  return days === 0 ? null : new Date(now.getTime() + days * 86_400_000)
}

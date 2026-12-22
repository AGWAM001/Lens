import { z } from 'zod'

/**
 * Machine-readable code for every validation error produced by
 * {@link formatValidationError}. Callers can branch on this instead of
 * parsing the human-readable message.
 */
export const VALIDATION_ERROR_CODE = 'VALIDATION_ERROR'

/**
 * A number read from a query string (or a tool argument that may be one).
 *
 * `z.coerce.number()` alone calls `Number()` on the raw text, and
 * `Number('')` is `0`, so a parameter that is present but empty — or only
 * whitespace — would silently become zero. This rejects that instead,
 * naming the parameter, while a real `0`, a numeric string and a JSON
 * number all parse exactly as they did with plain coercion.
 *
 * Chain range or integer checks with `.pipe(z.number()...)` and finish with
 * `.optional()` or `.default(...)` at the call site, so those checks keep
 * their own messages.
 *
 * @param name the parameter name, used in the error message
 * @param message optional error message override
 */
export function queryNumber(
  name: string,
  message: string = `${name} must be a valid number`
) {
  return z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim() === '' ? Number.NaN : value,
    z.coerce.number({ error: message })
  )
}

/**
 * Turn a zod validation error into the standard error shape.
 *
 * Every route uses this one formatter so a caller sees the same shape for
 * the same class of mistake, no matter which route rejected the request.
 * Messages name the parameter and what was expected.
 *
 * @param error the zod error to format
 * @param code optional machine-readable code override (defaults to
 *             {@link VALIDATION_ERROR_CODE}); used for rejections that are
 *             not plain validation errors, e.g. unsupported parameters.
 */
export function formatValidationError(
  error: z.ZodError,
  code: string = VALIDATION_ERROR_CODE
): {
  error: string
  code: string
} {
  const issue = error.issues[0]
  const param = issue.path.length > 0 ? issue.path.join('.') : 'parameters'
  return {
    error: `Invalid ${param}: ${issue.message}`,
    code,
  }
}

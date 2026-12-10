/**
 * Browser stand-in for `node:module`. Runtime exports are unreachable in the
 * configured loader path and fail loud if that assumption changes.
 */

function unavailable(): never {
  throw new Error('node:module is not available in the browser')
}

/** Fail if browser boot reaches Node's module loader. */
export const createRequire = (): never => unavailable()

/** Fail if browser boot reaches Node/Bun's builtin module check. */
export const isBuiltin = (): never => unavailable()

/** Type-only peer for the vendored loader. */
export type LoadHookContext = never

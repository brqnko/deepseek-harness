/**
 * Browser stand-in for `node:url`. Runtime exports are unreachable in the
 * configured loader path and fail loud if that assumption changes.
 */

function unavailable(): never {
  throw new Error('node:url is not available in the browser')
}

/** Fail if browser boot reaches Node/Bun's file URL conversion. */
export const fileURLToPath = (): never => unavailable()

/** Fail if browser boot reaches Node/Bun's path-to-URL conversion. */
export const pathToFileURL = (): never => unavailable()

/** Default namespace stand-in for `import url from 'node:url'`. */
export default { fileURLToPath, pathToFileURL }

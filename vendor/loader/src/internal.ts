import { createRequire, isBuiltin, type LoadHookContext } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Dict } from '@deepseek-ai/cosmokit'

/** Node internal module format names handled by loader hooks. */
export type ModuleFormat = 'builtin' | 'commonjs' | 'json' | 'module' | 'wasm'
/** Source payload accepted by Node internal module load hooks. */
export type ModuleSource = string | ArrayBuffer

/** Result returned by a Node internal resolve hook. */
export interface ResolveResult {
  format: ModuleFormat
  url: string
}

/** Result returned by a Node internal load hook. */
export interface LoadResult {
  format: ModuleFormat
  source?: ModuleSource
}

type LoadCacheData = ModuleJob // | Function

/** @see https://github.com/nodejs/node/blob/main/lib/internal/modules/esm/module_map.js */
interface LoadCache extends Omit<Map<string, Dict<LoadCacheData>>, 'get' | 'set' | 'has'> {
  get(url: string, type?: string): LoadCacheData | undefined
  set(url: string, type?: string, job?: LoadCacheData): this
  has(url: string, type?: string): boolean
}

/** Minimal Node internal ModuleWrap surface used by HMR helpers. */
export interface ModuleWrap {
  url: string
  getNamespace(): any
}

/** @see https://github.com/nodejs/node/blob/main/lib/internal/modules/esm/module_job.js */
export interface ModuleJob {
  url: string
  loader: ModuleLoader
  module?: ModuleWrap
  importAttributes: ImportAttributes
  linked: Promise<ModuleJob[]>
  instantiate(): Promise<void>
  run(): Promise<{ module: ModuleWrap }>
}

/**
 * Node 22/23 ModuleLoader interface.
 *
 * Key methods:
 * - getModuleJobForImport(specifier, parentURL, importAttributes)
 * - resolve(specifier, parentURL, importAttributes) → Promise<ResolveResult>
 * - resolveSync(specifier, parentURL, importAttributes) → ResolveResult
 */
export interface ModuleLoaderV1 {
  version: 'v1'
  loadCache: LoadCache
  import(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<any>
  register(specifier: string | URL, parentURL?: string | URL, data?: any, transferList?: any[]): void
  getModuleJobForImport(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<ModuleJob>
  resolve(specifier: string, parentURL: string, importAttributes: ImportAttributes): Promise<ResolveResult>
  resolveSync(specifier: string, parentURL: string, importAttributes: ImportAttributes): ResolveResult
  load(specifier: string, context: Pick<LoadHookContext, 'format' | 'importAttributes'>): Promise<LoadResult>
}

/** Node 24+ module request object. */
export interface ModuleRequest {
  specifier: string
  attributes?: ImportAttributes
  phase?: ModulePhase
}

/** @see https://github.com/nodejs/node/blob/main/src/module_wrap.h */
export const enum ModulePhase {
  Source = 1,
  Evaluation = 2,
}

/** Opaque Node internal module request type marker. */
export type ModuleRequestType = unknown // internal symbols

/**
 * Node 24+ ModuleLoader interface.
 *
 * Breaking changes from v1:
 * - getModuleJobForImport removed → getOrCreateModuleJob(parentURL, request, requestType)
 * - resolve removed (became private #resolve) → resolveSync(parentURL, request)
 * - Parameter order reversed for resolveSync, request object { specifier, attributes }
 * - LoadCache became typed Map<url, { [type]: ModuleJob }> with delete only setting undefined
 */
export interface ModuleLoaderV2 {
  version: 'v2'
  loadCache: LoadCache
  import(specifier: string, parentURL: string, importAttributes: ImportAttributes, phase?: ModulePhase, isEntryPoint?: boolean): Promise<any>
  register(specifier: string | URL, parentURL?: string | URL, data?: any, transferList?: any[], isInternal?: boolean): void
  getOrCreateModuleJob(parentURL: string, request: ModuleRequest, requestType?: ModuleRequestType): Promise<ModuleJob>
  resolveSync(parentURL: string, request: ModuleRequest): ResolveResult
  load(url: string, context: Pick<LoadHookContext, 'format' | 'importAttributes'>): Promise<LoadResult>
}

/** Supported Node internal ESM loader shapes. */
export type ModuleLoader = ModuleLoaderV1 | ModuleLoaderV2

/** Helpers for locating the current Node internal module loader. */
export namespace ModuleLoader {
  let _cachedLoader: ModuleLoader | undefined

  function requireInternal(id: string): any {
    const require = createRequire(import.meta.url)
    if (process.execArgv.includes('--expose-internals')) {
      try {
        return require(id)
      } catch {}
    }
    try {
      return require('node-addon-require-builtin').requireBuiltin(id)
    } catch {}
  }

  /**
   * Locate and classify the running Node internal module loader.
   *
   * The shape is decided by which module-job API the loader owns, never by the
   * Node version: v2 landed in 24.12.0, so a major-version test mistags every
   * 24.0–24.11.1 loader as v2 and makes consumers call `resolveSync` with
   * reversed parameters. Arity is not usable either — `resolveSync` reports 2
   * under both shapes. A loader owning neither API is left unclassified rather
   * than guessed, so consumers take their documented no-internals path.
   * @returns the classified loader, or `undefined` when none is reachable or its shape is unknown.
   */
  interface BunRuntime {
    resolveSync(specifier: string, parent: string): string
  }

  function resolveWithBun(bun: BunRuntime, specifier: string, parentURL: string): ResolveResult {
    if (isBuiltin(specifier)) {
      return { format: 'builtin', url: specifier.startsWith('node:') ? specifier : `node:${specifier}` }
    }
    const parentPath = parentURL.startsWith('file:') ? fileURLToPath(parentURL) : parentURL
    const resolved = bun.resolveSync(specifier, parentPath)
    const format: ModuleFormat = resolved.endsWith('.json')
      ? 'json'
      : resolved.endsWith('.cjs')
        ? 'commonjs'
        : 'module'
    return { format, url: pathToFileURL(resolved).href }
  }

  function createBunLoader(bun: BunRuntime): ModuleLoaderV2 {
    const cache = new Map<string, Dict<LoadCacheData>>()
    const loadCache: LoadCache = {
      get size() { return cache.size },
      clear() { cache.clear() },
      delete(key: string) { return cache.delete(key) },
      entries() { return cache.entries() },
      forEach(cb, thisArg) { cache.forEach(cb, thisArg) },
      keys() { return cache.keys() },
      values() { return cache.values() },
      [Symbol.iterator]() { return cache[Symbol.iterator]() },
      [Symbol.toStringTag]: 'Map',
      get(url: string, type = 'default') { return cache.get(url)?.[type] },
      set(url: string, type = 'default', job?: LoadCacheData) {
        if (job === undefined) return this
        const slot = cache.get(url) ?? Object.create(null)
        slot[type] = job
        cache.set(url, slot)
        return this
      },
      has(url: string, type = 'default') { return cache.get(url)?.[type] !== undefined },
    }
    const loader: ModuleLoaderV2 = {
      version: 'v2',
      loadCache,
      resolveSync(parentURL: string, request: ModuleRequest): ResolveResult {
        return resolveWithBun(bun, request.specifier, parentURL)
      },
      async import(specifier: string, parentURL: string, attributes: ImportAttributes): Promise<any> {
        const { url } = this.resolveSync(parentURL, { specifier, attributes })
        return await import(url)
      },
      register(): void {},
      async getOrCreateModuleJob(): Promise<ModuleJob> {
        throw new Error('ModuleLoader.getOrCreateModuleJob is unavailable under Bun')
      },
      async load(): Promise<LoadResult> {
        throw new Error('ModuleLoader.load is unavailable under Bun')
      },
    }
    return loader
  }

  export function fromInternal(): ModuleLoader | undefined {
    if (_cachedLoader) return _cachedLoader
    if ('bun' in process.versions) {
      const bun = Reflect.get(globalThis, 'Bun') as BunRuntime | undefined
      if (bun !== undefined && typeof bun.resolveSync === 'function') {
        return _cachedLoader = createBunLoader(bun)
      }
    }
    const [major] = process.versions.node.split('.').map(Number)
    if (major < 22) return

    const raw = requireInternal('internal/modules/esm/loader')?.getOrInitializeCascadedLoader()
    if (!raw) return
    const version = typeof raw.getOrCreateModuleJob === 'function'
      ? 'v2'
      : typeof raw.getModuleJobForImport === 'function' ? 'v1' : undefined
    if (!version) return
    return _cachedLoader = Object.assign(raw, { version })
  }
}

import vm from 'vm'
import { writeFileSync } from 'fs'
import { overridePath } from '../utils/dirs'

interface CompiledOverride {
  source: string
  script: vm.Script
}

/**
 * Cached compiled override scripts, keyed by override id.
 * Source is compared on each use so stale compiles are discarded when the file changes.
 */
const compiledOverrideScripts = new Map<string, CompiledOverride>()

/**
 * Drop cached compiled script(s). Call when override source is written or removed.
 */
export function invalidateOverrideScriptCache(id?: string): void {
  if (id) {
    compiledOverrideScripts.delete(id)
  } else {
    compiledOverrideScripts.clear()
  }
}

function getCompiledOverrideScript(id: string, source: string): vm.Script {
  const cached = compiledOverrideScripts.get(id)
  if (cached && cached.source === source) {
    return cached.script
  }

  // Config is passed via context.__config__ — never embed it in source with JSON.stringify.
  // The old path (`main(${JSON.stringify(profile)})`) forced V8 to parse multi-MB profiles as
  // JS object literals on every run, which is both slow and memory-heavy.
  const script = new vm.Script(
    `${source}\n;__result__ = typeof main === 'function' ? main(__config__) : undefined;`,
    { filename: `override-${id}.js` }
  )
  compiledOverrideScripts.set(id, { source, script })
  return script
}

function createOverrideConsole(log: (type: string, data: string, flag?: string) => void): {
  log: (data: unknown) => void
  info: (data: unknown) => void
  error: (data: unknown) => void
  debug: (data: unknown) => void
} {
  return Object.freeze({
    log(data: unknown) {
      log('log', JSON.stringify(data))
    },
    info(data: unknown) {
      log('info', JSON.stringify(data))
    },
    error(data: unknown) {
      log('error', JSON.stringify(data))
    },
    debug(data: unknown) {
      log('debug', JSON.stringify(data))
    }
  })
}

/**
 * Run a user (or built-in) JS override against a profile.
 *
 * Memory strategy:
 * - Compile `vm.Script` once per (id, source) and reuse across generateProfile calls
 * - Pass the config object through the VM context by reference (no JSON round-trip, no deep clone)
 * - YAML overrides already mutate in place; JS scripts follow the same model
 *
 * Fail-soft: on exception, returns the input profile reference (may be partially mutated if the
 * script threw mid-update). Callers that need a pristine copy should clone before invoking.
 */
export function runOverrideScript(
  profile: IMihomoConfig,
  script: string,
  item: IOverrideItem
): IMihomoConfig {
  const log = (type: string, data: string, flag = 'a'): void => {
    writeFileSync(overridePath(item.id, 'log'), `[${type}] ${data}\n`, {
      encoding: 'utf-8',
      flag
    })
  }

  try {
    const context: {
      console: ReturnType<typeof createOverrideConsole>
      __config__: IMihomoConfig
      __result__: unknown
    } = {
      console: createOverrideConsole(log),
      // Pass by reference: shares one config graph with the factory pipeline instead of
      // materializing another multi-MB copy via JSON.stringify / structuredClone.
      __config__: profile,
      __result__: undefined
    }
    vm.createContext(context)

    log('info', '开始执行脚本', 'w')
    getCompiledOverrideScript(item.id, script).runInContext(context)

    const newProfile = context.__result__
    if (typeof newProfile !== 'object' || newProfile === null) {
      throw new Error('脚本返回值必须是对象')
    }
    log('info', '脚本执行成功')
    return newProfile as IMihomoConfig
  } catch (e) {
    log('exception', `脚本执行失败：${e}`)
    return profile
  }
}

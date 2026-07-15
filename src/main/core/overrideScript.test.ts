import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

let TMP = ''
vi.mock('../utils/dirs', () => ({
  overridePath: (id: string, ext: string) => join(TMP, `${id}.${ext}`)
}))

import { runOverrideScript, invalidateOverrideScriptCache } from './overrideScript'

function item(id = 'ov-1'): IOverrideItem {
  return {
    id,
    name: 'test',
    type: 'local',
    ext: 'js',
    updated: Date.now()
  }
}

function profile(extra: Partial<IMihomoConfig> = {}): IMihomoConfig {
  return {
    proxies: [
      { name: 'node-a', type: 'ss', server: '1.1.1.1', port: 443 },
      { name: 'node-b', type: 'ss', server: '2.2.2.2', port: 443 }
    ],
    'proxy-groups': [{ name: 'AUTO', type: 'url-test', proxies: ['node-a', 'node-b'] }],
    rules: ['MATCH,AUTO'],
    ...extra
  } as IMihomoConfig
}

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), 'override-script-'))
  invalidateOverrideScriptCache()
})

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true })
  invalidateOverrideScriptCache()
})

describe('runOverrideScript', () => {
  it('runs main(config) and returns the transformed object', () => {
    const script = `
      function main(config) {
        config.mode = 'rule'
        config.rules.push('DOMAIN-SUFFIX,example.com,DIRECT')
        return config
      }
    `
    const result = runOverrideScript(profile(), script, item())
    expect(result.mode).toBe('rule')
    expect(result.rules).toContain('DOMAIN-SUFFIX,example.com,DIRECT')
  })

  it('passes config by reference (in-place mutation is visible on the input)', () => {
    const original = profile()
    const script = `
      function main(config) {
        config.rules = ['MATCH,DIRECT']
        return config
      }
    `
    const result = runOverrideScript(original, script, item())
    expect(result).toBe(original)
    expect(original.rules).toEqual(['MATCH,DIRECT'])
  })

  it('returns the original profile when main is missing or returns non-object', () => {
    const original = profile()
    const missing = runOverrideScript(original, `const x = 1`, item('missing-main'))
    expect(missing).toBe(original)

    const badReturn = runOverrideScript(
      original,
      `function main() { return 42 }`,
      item('bad-return')
    )
    expect(badReturn).toBe(original)
  })

  it('returns the original profile when the script throws', () => {
    const original = profile()
    const result = runOverrideScript(
      original,
      `function main(config) { throw new Error('boom'); return config }`,
      item('throws')
    )
    expect(result).toBe(original)
  })

  it('writes execution log to override log file', () => {
    const id = 'with-log'
    runOverrideScript(
      profile(),
      `function main(config) { console.log('hello'); return config }`,
      item(id)
    )
    const log = readFileSync(join(TMP, `${id}.log`), 'utf-8')
    expect(log).toContain('[info] 开始执行脚本')
    expect(log).toContain('[log]')
    expect(log).toContain('hello')
    expect(log).toContain('[info] 脚本执行成功')
  })

  it('reuses a compiled script across runs (cache keyed by id+source)', () => {
    const script = `
      function main(config) {
        config['log-level'] = 'debug'
        return config
      }
    `
    const ov = item('cached')
    const a = runOverrideScript(profile(), script, ov)
    const b = runOverrideScript(profile({ mode: 'global' } as Partial<IMihomoConfig>), script, ov)
    expect(a['log-level']).toBe('debug')
    expect(b['log-level']).toBe('debug')
    expect(b.mode).toBe('global')
  })

  it('picks up source changes when source string differs (no manual invalidation required)', () => {
    const ov = item('versioned')
    const v1 = `function main(config) { config.mode = 'rule'; return config }`
    const v2 = `function main(config) { config.mode = 'global'; return config }`

    expect(runOverrideScript(profile(), v1, ov).mode).toBe('rule')
    expect(runOverrideScript(profile(), v2, ov).mode).toBe('global')

    invalidateOverrideScriptCache(ov.id)
    expect(runOverrideScript(profile(), v1, ov).mode).toBe('rule')
  })

  it('handles large profiles without embedding them as source (smoke)', () => {
    const proxies = Array.from({ length: 2000 }, (_, i) => ({
      name: `node-${i}`,
      type: 'ss',
      server: `10.0.${Math.floor(i / 256)}.${i % 256}`,
      port: 443
    }))
    const fat = profile({
      proxies,
      'proxy-groups': [
        {
          name: 'AUTO',
          type: 'url-test',
          proxies: proxies.map((p) => p.name)
        }
      ]
    } as Partial<IMihomoConfig>)

    const script = `
      function main(config) {
        config.proxies = config.proxies.filter((_, i) => i % 2 === 0)
        return config
      }
    `
    const result = runOverrideScript(fat, script, item('fat'))
    expect(result.proxies).toHaveLength(1000)
    // by-reference: input is the same object graph
    expect(result).toBe(fat)
    expect(fat.proxies).toHaveLength(1000)
  })
})

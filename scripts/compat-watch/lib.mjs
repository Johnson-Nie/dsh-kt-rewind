// scripts/compat-watch/lib.mjs — 纯函数：版本选择、依赖升级、兼容清单与发布元数据更新。
// 副作用（npm/git/agent）都在 watch.mjs；这里只做可单测的文本与数据变换。

/**
 * 解析 semver（数字三段 + 可选 prerelease + 可选 build）。
 * @param {unknown} input
 * @returns {{core: number[], pre: string[]} | null}
 */
export function parseSemver(input) {
  if (typeof input !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(input.trim())
  if (match === null) return null
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split('.') }
}

/**
 * semver 优先级比较（与 plugin/lib/compat.mjs 口径一致）。
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareVersions(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (a === null || b === null) throw new Error(`无效版本：${left} / ${right}`)
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] - b.core[index]
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNum = /^\d+$/u.test(x)
    const yNum = /^\d+$/u.test(y)
    if (xNum && yNum) return Number(x) - Number(y)
    if (xNum) return -1
    if (yNum) return 1
    return x < y ? -1 : 1
  }
  return 0
}

/**
 * 判断版本是否满足空格分隔比较符区间（>=、>、<=、<、=）。
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 */
export function satisfiesRange(version, range) {
  const parsed = parseSemver(version)
  if (parsed === null || typeof range !== 'string') return false
  const comparators = range.trim().split(/\s+/u).filter(Boolean)
  if (comparators.length === 0) return false
  for (const comparator of comparators) {
    const match = /^(>=|<=|>|<|=)?(.+)$/u.exec(comparator)
    const target = parseSemver(match[2])
    if (target === null) return false
    const diff = compareVersions(version, match[2])
    const op = match[1] ?? '='
    if (op === '>=' && diff < 0) return false
    if (op === '>' && diff <= 0) return false
    if (op === '<=' && diff > 0) return false
    if (op === '<' && diff >= 0) return false
    if (op === '=' && diff !== 0) return false
  }
  return true
}

/**
 * 从 npm 全部已发布版本里选一个高于基线的最新候选版本。
 * @param {string} baseline
 * @param {string[]} versions
 * @returns {string | null}
 */
export function selectCandidateVersion(baseline, versions) {
  if (parseSemver(baseline) === null) throw new Error(`基线版本无效：${baseline}`)
  let best = null
  for (const version of versions) {
    if (parseSemver(version) === null) continue
    if (compareVersions(version, baseline) <= 0) continue
    if (best === null || compareVersions(version, best) > 0) best = version
  }
  return best
}

/**
 * 从 electron-updater 频道清单（YAML）里取 version 字段。
 * @param {string} yamlText
 * @returns {string | null}
 */
export function parseFeedVersion(yamlText) {
  if (typeof yamlText !== 'string') return null
  const match = /^version:\s*'?([^'\s]+)'?\s*$/mu.exec(yamlText)
  if (match === null || parseSemver(match[1]) === null) return null
  return match[1]
}

/**
 * 若候选版本落在现有支持区间外，把区间上界扩到候选所在 minor 的下一个 minor。
 * @param {string} range
 * @param {string} candidate
 * @returns {string}
 */
export function widenRangeForCandidate(range, candidate) {
  if (satisfiesRange(candidate, range)) return range.trim()
  const parsed = parseSemver(candidate)
  if (parsed === null) throw new Error(`候选版本无效：${candidate}`)
  const upper = `${parsed.core[0]}.${parsed.core[1] + 1}.0-0`
  const lower = /^(>=)(\S+)(\s+<)(\S+)$/u.exec(range.trim())
  if (lower !== null) return `>=${lower[2]} <${upper}`
  return `>=0.0.0-0 <${upper}`
}

/**
 * 从候选宿主的 peerDependencies 推断应配套的 Cordis 精确版本（仅处理 ~x.y.z / x.y.z）。
 * @param {object} candidateMeta
 * @param {string[]} cordisVersions
 * @returns {string | undefined}
 */
export function resolveCordisVersion(candidateMeta, cordisVersions) {
  const range = candidateMeta?.peerDependencies?.['@deepseek-ai/cordis']
  if (typeof range !== 'string') return undefined
  const match = /^[~^]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(range.trim())
  if (match === null) return undefined
  return Array.isArray(cordisVersions) && cordisVersions.includes(match[1]) ? match[1] : undefined
}

/**
 * 计算应用新宿主版本后的 plugin/package.json 内容。
 * @param {object} pkg 原始 package.json 对象
 * @param {object} options
 * @param {string} options.baseline
 * @param {string} options.candidate
 * @param {string} [options.cordisVersion]
 * @param {string} options.supportedRange 当前 lib/compat.mjs 区间
 * @returns {{ pkg: object, changed: boolean }}
 */
export function preparePackageJson(pkg, { baseline, candidate, cordisVersion, supportedRange }) {
  const next = structuredClone(pkg)
  let changed = false
  const dev = next.devDependencies ?? {}
  for (const name of Object.keys(dev)) {
    if (!name.startsWith('@deepseek-ai/dsh-')) continue
    const value = String(dev[name])
    const bare = value.replace(/^[\^~]/u, '')
    if (bare !== baseline) continue
    const updated = value.startsWith('^') ? `^${candidate}` : candidate
    if (updated !== value) {
      dev[name] = updated
      changed = true
    }
  }
  if (cordisVersion !== undefined && dev['@deepseek-ai/cordis'] !== cordisVersion) {
    dev['@deepseek-ai/cordis'] = cordisVersion
    changed = true
  }
  const newRange = widenRangeForCandidate(supportedRange, candidate)
  if (newRange !== supportedRange.trim()) {
    next.engines = { ...(next.engines ?? {}), dsh: newRange }
    const upper = newRange.split(/\s+/u).at(-1).replace(/^</u, '')
    const peers = next.peerDependencies ?? {}
    for (const name of Object.keys(peers)) {
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      if (satisfiesRange(candidate, String(peers[name]))) continue
      peers[name] = `${peers[name]} || >=${candidate} <${upper}`
    }
    changed = true
  }
  // 新宿主版本验证通过后同步 workshop 兼容白名单（无论区间是否扩大，去重追加候选版本）。
  const workshopVersions = next.dshWorkshop?.compatibility?.dshVersions
  if (Array.isArray(workshopVersions) && !workshopVersions.includes(candidate)) {
    next.dshWorkshop = { ...next.dshWorkshop, compatibility: { ...next.dshWorkshop.compatibility, dshVersions: [...workshopVersions, candidate] } }
    changed = true
  }
  return { pkg: next, changed }
}

/**
 * 更新 plugin/lib/compat.mjs 的已验证版本清单与支持区间。
 * @param {string} source
 * @param {{ candidate: string, supportedRange: string }} options
 * @returns {string}
 */
export function updateCompatModule(source, { candidate, supportedRange }) {
  let next = source
  const listMatch = /export const SUPPORTED_DSH_VERSIONS = Object\.freeze\(\[([^\]]*)\]\)/u.exec(next)
  if (listMatch === null) throw new Error('找不到 SUPPORTED_DSH_VERSIONS 声明')
  const versions = [...listMatch[1].matchAll(/'([^']+)'/gu)].map((item) => item[1])
  if (!versions.includes(candidate)) versions.push(candidate)
  const rebuilt = `export const SUPPORTED_DSH_VERSIONS = Object.freeze([${versions.map((v) => `'${v}'`).join(', ')}])`
  next = next.slice(0, listMatch.index) + rebuilt + next.slice(listMatch.index + listMatch[0].length)
  const rangeMatch = /export const SUPPORTED_DSH_RANGE = '([^']+)'/u.exec(next)
  if (rangeMatch === null) throw new Error('找不到 SUPPORTED_DSH_RANGE 声明')
  if (rangeMatch[1] !== supportedRange) {
    next = next.replace(rangeMatch[0], `export const SUPPORTED_DSH_RANGE = '${supportedRange}'`)
  }
  return next
}

/**
 * 准备阶段：只扩大 plugin/lib/compat.mjs 的支持区间，不提前把未验证的候选版本写进已验证清单。
 * 候选跨区间上界时，新宿主 verify 里的 compat 断言需要这一步才能通过；已验证清单留到收尾复测通过后再追加。
 * @param {string} source
 * @param {string} supportedRange
 * @returns {string}
 */
export function updateCompatRange(source, supportedRange) {
  const rangeMatch = /export const SUPPORTED_DSH_RANGE = '([^']+)'/u.exec(source)
  if (rangeMatch === null) throw new Error('找不到 SUPPORTED_DSH_RANGE 声明')
  if (rangeMatch[1] === supportedRange) return source
  return source.slice(0, rangeMatch.index) + `export const SUPPORTED_DSH_RANGE = '${supportedRange}'` + source.slice(rangeMatch.index + rangeMatch[0].length)
}

/**
 * 更新 plugin/docs/compatibility.md 里两处已验证宿主列表。
 * @param {string} markdown
 * @param {string[]} versions
 * @returns {string}
 */
export function updateCompatibilityDoc(markdown, versions) {
  const listed = versions.map((version) => `\`${version}\``).join('、')
  let next = markdown.replace(/^\| 已验证 DSH 宿主 \|.*$/mu, `| 已验证 DSH 宿主 | ${listed}（\`@deepseek-ai/dsh-session\` 版本口径） |`)
  next = next.replace(/（已验证 [^）]+）/gu, `（已验证 ${listed}）`)
  return next
}

/**
 * 准备阶段：把 compat 测试里 readHostDshVersion 的硬编码旧基线断言改成候选版本。
 * 只改这一条版本钉死断言，其余测试保持原样作为行为契约。
 * @param {string} text
 * @param {{ baseline: string, candidate: string }} options
 * @returns {string}
 */
export function updateCompatTestPin(text, { baseline, candidate }) {
  if (baseline === candidate) return text
  return text.replaceAll(`assert.equal(version, '${baseline}')`, `assert.equal(version, '${candidate}')`)
}

/**
 * 收尾阶段：把候选版本加入 compat 测试的 deepEqual 期望数组。
 * @param {string} text
 * @param {{ baseline: string, candidate: string }} options
 * @returns {string}
 */
export function appendVerifiedVersionToCompatTest(text, { baseline, candidate }) {
  const regex = /(assert\.deepEqual\(\[\.\.\.SUPPORTED_DSH_VERSIONS\], \[)([^\]]*)(\]\))/u
  const match = regex.exec(text)
  if (match === null || match[2].includes(`'${candidate}'`) || !match[2].includes(`'${baseline}'`)) return text
  return text.replace(regex, `$1$2, '${candidate}'$3`)
}

/**
 * 抽取测试文件里的断言语句行（去掉首尾空白，忽略注释行）。
 * @param {string} text
 * @returns {string[]}
 */
export function extractAssertionLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('//') && /\bassert(?:\.\w+)?\s*\(/u.test(line))
}

/**
 * 对比自动适配前后的既有测试文件，找出被删除或被改弱（原断言行消失）的断言。
 * 只允许新增测试/新增断言；既有断言必须原样保留，冲突交由人工决策。
 * @param {Record<string, string>} before 相对路径 → 原文件内容
 * @param {Record<string, string>} after 相对路径 → 当前文件内容
 * @returns {string[]} 问题列表；空数组表示完整性未被破坏
 */
export function findWeakenedTestAssertions(before, after) {
  const problems = []
  for (const [file, source] of Object.entries(before)) {
    if (typeof after[file] !== 'string') {
      problems.push(`${file}: 既有测试文件被删除`)
      continue
    }
    const remaining = new Set(extractAssertionLines(after[file]))
    for (const line of extractAssertionLines(source)) {
      if (!remaining.has(line)) problems.push(`${file}: 既有断言被删除或改弱：${line}`)
    }
    const skipPattern = /\b(?:test|it|describe)\.(?:skip|todo|only)\s*\(/gu
    if ((after[file].match(skipPattern) ?? []).length > (source.match(skipPattern) ?? []).length) {
      problems.push(`${file}: 新增 skip/todo/only 跳过既有测试`)
    }
  }
  return problems
}

/**
 * patch 版本号 +1（去掉 prerelease 后缀）。
 * @param {string} version
 * @returns {string}
 */
export function bumpPatch(version) {
  const parsed = parseSemver(version)
  if (parsed === null) throw new Error(`插件版本无效：${version}`)
  return `${parsed.core[0]}.${parsed.core[1]}.${parsed.core[2] + 1}`
}

/**
 * 生成 CHANGELOG 条目。
 * @param {{ newVersion: string, date: string, candidate: string, baseline: string, changedFiles: string[], agentRounds: number }} details
 * @returns {string}
 */
export function buildChangelogEntry({ newVersion, date, candidate, baseline, changedFiles, agentRounds }) {
  const sourceNote = changedFiles.length === 0
    ? '无需改源码，只登记新宿主。'
    : `源码改动：${changedFiles.map((file) => `\`${file}\``).join('、')}；自动适配代理修复 ${agentRounds} 轮。`
  return [
    `## ${newVersion} — ${date}`,
    '',
    `- **自动适配 DSH ${candidate}**：在隔离 worktree 内升级宿主 devDependencies 并跑通 \`npm run verify\` 与旧宿主回归（基线 ${baseline}）；已验证宿主清单追加 \`${candidate}\`。${sourceNote}`,
  ].join('\n')
}

/**
 * 把新条目插到 `# Changelog` 标题后；已有同版本条目时原样返回。
 * @param {string} text
 * @param {string} newVersion
 * @param {string} entry
 * @returns {string}
 */
export function upsertChangelog(text, newVersion, entry) {
  if (new RegExp(`^## ${newVersion.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} `, 'mu').test(text)) return text
  const marker = '# Changelog\n\n'
  const index = text.indexOf(marker)
  if (index === -1) throw new Error('找不到 CHANGELOG 的 "# Changelog" 标题')
  return `${text.slice(0, index + marker.length)}${entry}\n\n${text.slice(index + marker.length)}`
}

/**
 * 生成根 CHANGELOG（用户向）的自动适配版本节。
 * 与 plugin/CHANGELOG.md 的内部明细不同：只写用户能感知的变化，不提 worktree / verify / 依赖版本 / 测试计数。
 * @param {{ newVersion: string, date: string, candidate: string, changedFiles: string[] }} details
 * @returns {string}
 */
export function buildUserChangelogEntry({ newVersion, date, candidate, changedFiles }) {
  const section = changedFiles.length === 0 ? '兼容性' : '修复'
  const body = changedFiles.length === 0
    ? `- **适配 DSH \`${candidate}\`**：已验证可直接在该版本运行，行为无变化，无需任何操作。`
    : `- **适配 DSH \`${candidate}\`**：修复与新宿主的兼容问题，升级后即可正常使用。`
  return [`## ${newVersion} — ${date}`, '', `### ${section}`, '', body].join('\n')
}

/**
 * 把用户向版本节插到根 CHANGELOG 第一个 `## ` 版本标题之前（保留顶部说明段）；已有同版本节时原样返回。
 * @param {string} text
 * @param {string} newVersion
 * @param {string} entry
 * @returns {string}
 */
export function upsertUserChangelog(text, newVersion, entry) {
  if (new RegExp(`^## ${newVersion.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} `, 'mu').test(text)) return text
  const firstHeading = /^## /mu.exec(text)
  if (firstHeading === null) return `${text.replace(/\s*$/u, '')}\n\n${entry}\n`
  return `${text.slice(0, firstHeading.index)}${entry}\n\n${text.slice(firstHeading.index)}`
}

/**
 * 同步 package-lock.json 根版本号，避免 npm ci 因 package.json / lock 版本不一致报错。
 * @param {string} lockText
 * @param {string} newVersion
 * @returns {string}
 */
export function syncLockVersion(lockText, newVersion) {
  const lock = JSON.parse(lockText)
  lock.version = newVersion
  if (lock.packages && lock.packages[''] !== undefined) lock.packages[''].version = newVersion
  return `${JSON.stringify(lock, null, 2)}\n`
}

/**
 * 判断自动适配代理是否根本没跑起来（模型/配置等基础设施故障）。
 * dsh 启动阶段报 UNKNOWN_MODEL / UNKNOWN_PROVIDER，或进程非零退出且没有任何输出时，
 * 重试下一轮没有意义，流水线应直接判「代理不可用」而不是写「适配未通过」。
 * 代理正常运行后给出的失败结论（非零退出但带输出）不算不可用，仍按原流程重试/出报告。
 * @param {{ code: number | null, output: string }} agent
 * @returns {{ unavailable: boolean, detail: string }}
 */
export function classifyAgentFailure(agent) {
  const output = typeof agent?.output === 'string' ? agent.output : ''
  const configError = /UNKNOWN_(?:MODEL|PROVIDER)[^\n]*/u.exec(output)
  if (configError !== null) return { unavailable: true, detail: configError[0].trim() }
  if (agent?.code !== 0 && output.trim() === '') {
    return { unavailable: true, detail: `代理进程退出码=${agent?.code ?? 'null'}，无任何输出` }
  }
  return { unavailable: false, detail: '' }
}

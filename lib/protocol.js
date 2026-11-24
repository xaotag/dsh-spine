/**
 * 脊髓接口 —— 每根肢体都要实现这一组方法，脊柱本身永不因新肢体而改动。
 *
 * 设计取自生物：
 *   感觉神经 (afferent)  → list / read / status
 *   运动神经 (efferent)  → run / send / keys / kill
 *   反射     (reflex)    → wait
 *
 * 一根肢体的最小实现是 5 个方法：list / run / send / read / kill。
 * wait 与 keys 可选，缺失时脊柱降级（轮询 / 不支持）。
 *
 * 关键约定：
 *   - 所有方法都 async，失败抛 LimbError（脊柱统一转成工具错误，不炸整个会话）
 *   - id 是肢体内部的实体标识（herdr 里就是终端名或 address）
 *   - status 归一化，脊柱不关心肢体自己的状态词表
 */

/** 归一化后的实体状态。脊柱只用这四种，肢体负责映射。 */
export const STATUS = {
  /** 正在干活 */
  WORKING: 'working',
  /** 空闲/等待指令 */
  IDLE: 'idle',
  /** 已结束（成功或失败都归这里，细节看 exitCode） */
  DONE: 'done',
  /** 状态未知（肢体不上报，例如裸 bash） */
  UNKNOWN: 'unknown',
}

/** 肢体调用失败。脊柱捕获后转成工具错误，不影响其它肢体与会话。 */
export class LimbError extends Error {
  constructor(message, { limb, cause, code } = {}) {
    super(message)
    this.name = 'LimbError'
    this.limb = limb
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * 一根肢体。
 *
 * 子类只需覆写自己支持的方法；脊柱在调用前用 supports() 判断，
 * 不支持时给出清晰提示而不是 TypeError。
 */
export class Limb {
  /** 肢体名，工具参数里的 `limb` 就用它。 */
  name = 'unnamed'

  /** 人类可读标签，用于本体感摘要。 */
  label = 'Unnamed limb'

  /**
   * 肢体当前是否可用。不可用时脊柱标 unavailable 并跳过，不影响其它肢体。
   * @returns {Promise<{available: boolean, detail?: string}>}
   */
  async probe() {
    return { available: true }
  }

  /**
   * 感觉：列出当前所有实体。
   * @returns {Promise<Array<{id: string, name?: string, status: string, title?: string,
   *   cwd?: string, pid?: number, exitCode?: number|null, createdAt?: number, raw?: unknown}>>}
   */
  async list() {
    throw new LimbError(`${this.name} does not implement list()`, { limb: this.name })
  }

  /**
   * 运动：新建一个实体（起进程/终端）。
   * @param {{name?: string, cmd?: string, argv?: string[], cwd?: string}} opts
   * @returns {Promise<object>} 归一化实体
   */
  async run(_opts) {
    throw new LimbError(`${this.name} does not implement run()`, { limb: this.name })
  }

  /**
   * 运动：给实体发文本（是否回车由肢体决定）。
   * @param {string} id
   * @param {string} text
   */
  async send(_id, _text) {
    throw new LimbError(`${this.name} does not implement send()`, { limb: this.name })
  }

  /**
   * 运动：发按键（可选能力）。
   * @param {string} id
   * @param {string[]} keys
   */
  async keys(_id, _keys) {
    throw new LimbError(`${this.name} does not implement keys()`, { limb: this.name })
  }

  /**
   * 感觉：读实体输出。
   * @param {string} id
   * @param {{lines?: number}} opts
   * @returns {Promise<string>}
   */
  async read(_id, _opts) {
    throw new LimbError(`${this.name} does not implement read()`, { limb: this.name })
  }

  /**
   * 反射：等实体完成（可选能力，缺失时脊柱用 list 轮询降级）。
   * @param {string} id
   * @param {{timeoutMs?: number}} opts
   * @returns {Promise<{status: string, exitCode?: number|null}>}
   */
  async wait(_id, _opts) {
    throw new LimbError(`${this.name} does not implement wait()`, { limb: this.name })
  }

  /**
   * 运动：终止实体。
   * @param {string} id
   */
  async kill(_id) {
    throw new LimbError(`${this.name} does not implement kill()`, { limb: this.name })
  }

  /**
   * 能力声明，脊柱用它决定降级策略与工具提示。
   * @returns {{wait: boolean, keys: boolean}}
   */
  capabilities() {
    const own = (m) => typeof this[m] === 'function' && this[m] !== Limb.prototype[m]
    return { wait: own('wait'), keys: own('keys') }
  }
}

/**
 * 把肢体返回的杂项状态归一到 STATUS。
 * 肢体可以自己实现更精确的映射；这个只是通用兜底。
 */
export function normalizeStatus(value, { exitCode = null } = {}) {
  const s = String(value ?? '').toLowerCase()
  if (s === 'working' || s === 'running' || s === 'busy' || s === 'live') return STATUS.WORKING
  if (s === 'idle' || s === 'ready' || s === 'waiting') return STATUS.IDLE
  if (s === 'done' || s === 'finished' || s === 'exited' || s === 'dead') return STATUS.DONE
  if (exitCode !== null && exitCode !== undefined) return STATUS.DONE
  return STATUS.UNKNOWN
}

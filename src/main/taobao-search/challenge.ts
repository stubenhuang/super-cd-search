/**
 * Shared by the risk state machine and the serial queue. Zero imports so the
 * queue can reject skipped jobs without importing the risk module back.
 */
/** A job that hit manual verification (or a batch-level skip) is never cached. */
export class TaobaoChallengeError extends Error {
  constructor(message = '淘宝搜索需要登录或滑动验证') {
    super(message)
    this.name = 'TaobaoChallengeError'
  }
}

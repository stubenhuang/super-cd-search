/**
 * Small fixtures shared by the platform-query suites: the fetch stub and the
 * IPC handler finder that were copy-pasted between files.
 */

/** A `Response`-shaped stub for the throttled-fetch mocks. */
export function okJson(data: unknown) {
  return { ok: true, status: 200, json: async () => data }
}

/**
 * Find the handler an `ipcMain.handle(channel, ...)` registered, so a suite can
 * invoke it directly without stubbing the whole Electron IPC layer.
 */
export function registeredHandler(ipcMainMock: { handle: { mock: { calls: unknown[][] } } }, channel: string) {
  const call = ipcMainMock.handle.mock.calls.find(([name]) => name === channel)
  return call?.[1] as ((...args: unknown[]) => unknown) | undefined
}

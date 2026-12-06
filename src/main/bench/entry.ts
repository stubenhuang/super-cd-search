/**
 * Node-side entry for scripts/bench-smart-search.mjs.
 *
 * Kept out of the Electron bundle (electron-vite only builds src/main/index.ts);
 * the bench script stubs `electron` / `electron-store` so no app settings file
 * is read or written and no second Electron instance is ever launched.
 */
export { querySmartSearch } from '../queries/smart-search'
export { setSetting } from '../settings'
export { initLogger } from '../logger'
export { clearAllCaches } from '../queries/cache'
export { browserPool } from '../browser/pool'
export { closeJpBrowser } from '../jp-market/runtime'
export { setSocksProxyOverride } from '../settings/proxy'
export { prewarmExchangeRates } from '../currency'
export { getJpBrowser } from '../jp-market/runtime'
export { SMART_SEARCH_SITES } from '../../shared/smart-search'

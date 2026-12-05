import type { WsaSettings } from './types'

/**
 * Defaults for the 元宝搜索 (WSA SearchPro) source. The service API KEY is only
 * shown once at creation time, so it must be supplied by the user in settings;
 * it travels only in the `Authorization` header and never reaches logs.
 * The source is an opt-in phase-two keyword source (absent from
 * DEFAULT_SEARCH_PLATFORMS); its first SearchPro query comes from the phase-one
 * artist/name keyword shared with Taobao, and an agent may refine it from there.
 */
export const DEFAULT_WSA_SETTINGS: WsaSettings = {
  apiKey: ''
}

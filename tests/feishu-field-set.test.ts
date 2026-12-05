import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { FeishuSettings } from '../src/shared/types'

const { mockListFields } = vi.hoisted(() => ({ mockListFields: vi.fn() }))
vi.mock('../src/main/feishu/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/feishu/client')>(),
  listFields: mockListFields
}))

import {
  archiveFieldSetKey,
  getArchiveFieldSet,
  intersectFields,
  resetArchiveFieldSet
} from '../src/main/feishu/field-set'
import { fieldSetKey, LISTING_DETAIL_FIELDS } from '../src/shared/feishu'

const CONFIG: FeishuSettings = {
  enabled: true, appId: 'cli_a1', appSecret: 'secret', appToken: 'appTOKEN', tableId: 'tblXYZ'
}

function fields(...names: string[]) {
  return names.map(field_name => ({ field_name, is_primary: false, type: 1 }))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetArchiveFieldSet()
})

describe('field-set snapshot', () => {
  it('intersects desired fields with real columns', () => {
    expect(intersectFields(['编号', 'name', '已上架'], new Set(['编号', 'name']))).toEqual(['编号', 'name'])
    expect(archiveFieldSetKey()).toBe('unknown')
  })

  it('caches listFields within the TTL and exposes a stable key', async () => {
    mockListFields.mockResolvedValue(fields('编号', 'name', 'resultsJson', '已上架'))
    const first = await getArchiveFieldSet(CONFIG)
    const second = await getArchiveFieldSet(CONFIG)
    expect(mockListFields).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
    expect(first.key).toBe(fieldSetKey(intersectFields(LISTING_DETAIL_FIELDS, first.names)))
    expect(archiveFieldSetKey()).toBe(first.key)
  })

  it('refetches on config change and on reset', async () => {
    mockListFields.mockResolvedValue(fields('编号'))
    await getArchiveFieldSet(CONFIG)
    await getArchiveFieldSet({ ...CONFIG, tableId: 'tblOTHER' })
    expect(mockListFields).toHaveBeenCalledTimes(2)
    resetArchiveFieldSet()
    expect(archiveFieldSetKey()).toBe('unknown')
    await getArchiveFieldSet(CONFIG)
    expect(mockListFields).toHaveBeenCalledTimes(3)
  })
})

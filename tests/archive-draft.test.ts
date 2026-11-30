import { describe, it, expect } from 'vitest'
import type { FeishuSyncProgress } from '../src/shared/feishu'
import { buildInitialForm } from '../src/renderer/src/archiveForm'
import {
  ARCHIVE_DRAFT_MAX,
  draftFormFor,
  draftKeyToClear,
  putDraft
} from '../src/renderer/src/archiveDraft'

function progress(overrides: Partial<FeishuSyncProgress>): FeishuSyncProgress {
  return {
    taskId: 'task-1',
    catalogNumber: 'X-1',
    phase: 'done',
    percent: 100,
    status: 'ok',
    ...overrides
  }
}

const form = buildInitialForm([], null, { exists: false })

describe('putDraft / draftFormFor', () => {
  it('stores one draft per catalog number and returns the saved form', () => {
    const drafts = putDraft(new Map(), 'X-1', { ...form, name: '手工修改' }, 1)
    expect(draftFormFor(drafts, 'X-1')?.name).toBe('手工修改')
    expect(draftFormFor(drafts, 'X-2')).toBeNull()
  })

  it('refreshes an existing key so recently edited drafts survive eviction', () => {
    let drafts = new Map()
    for (let i = 0; i < ARCHIVE_DRAFT_MAX; i++) {
      drafts = putDraft(drafts, `X-${i}`, form, i)
    }
    drafts = putDraft(drafts, 'X-0', { ...form, name: '再次编辑' }, 999)
    drafts = putDraft(drafts, 'FRESH', form, 1000)
    expect(drafts.size).toBe(ARCHIVE_DRAFT_MAX)
    expect(drafts.has('X-1')).toBe(false)
    expect(draftFormFor(drafts, 'X-0')?.name).toBe('再次编辑')
    expect(drafts.has('FRESH')).toBe(true)
  })
})

describe('draftKeyToClear', () => {
  it('only clears a draft after a successful terminal frame with a catalog', () => {
    expect(draftKeyToClear(progress({ status: 'ok', catalogNumber: ' X-1 ' }))).toBe('X-1')
  })

  it('keeps drafts on failure, skip, running frames and unknown catalogs', () => {
    expect(draftKeyToClear(progress({ status: 'error' }))).toBeNull()
    expect(draftKeyToClear(progress({ status: 'skipped' }))).toBeNull()
    expect(draftKeyToClear(progress({ status: 'running' }))).toBeNull()
    expect(draftKeyToClear(progress({ catalogNumber: null }))).toBeNull()
    expect(draftKeyToClear(progress({ catalogNumber: '  ' }))).toBeNull()
    expect(draftKeyToClear(null)).toBeNull()
  })
})

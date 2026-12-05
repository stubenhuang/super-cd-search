import { describe, it, expect, vi } from 'vitest'

const { mockQueryDiscogsByBarcode } = vi.hoisted(() => ({
  mockQueryDiscogsByBarcode: vi.fn()
}))

vi.mock('../src/main/queries/discogs', () => ({ queryDiscogsByBarcode: mockQueryDiscogsByBarcode }))

import { resolveDiscogsBarcode } from '../src/main/barcode/providers'

describe('barcode provider wrappers', () => {
  it('resolveDiscogsBarcode maps found/no_token/not_found/error outcomes', async () => {
    mockQueryDiscogsByBarcode.mockResolvedValue({
      status: 'found',
      barcode: '4943674029365',
      catalogNumber: 'WPCS-11100',
      title: 'Luminosa',
      result: { link: 'https://www.discogs.com/release/1' }
    })
    expect(await resolveDiscogsBarcode('4943674029365')).toMatchObject({
      status: 'found',
      candidate: { catalogNumber: 'WPCS-11100', source: 'discogs', confidence: 'high' }
    })

    mockQueryDiscogsByBarcode.mockResolvedValue({ status: 'no_token', barcode: 'x' })
    expect(await resolveDiscogsBarcode('x')).toEqual({ status: 'no_token' })

    mockQueryDiscogsByBarcode.mockResolvedValue({ status: 'not_found', barcode: 'x' })
    expect(await resolveDiscogsBarcode('x')).toEqual({ status: 'not_found' })

    mockQueryDiscogsByBarcode.mockResolvedValue({ status: 'error', barcode: 'x', message: 'boom' })
    expect(await resolveDiscogsBarcode('x')).toEqual({ status: 'error', message: 'boom' })
  })
})

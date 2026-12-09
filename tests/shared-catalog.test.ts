import { describe, it, expect } from 'vitest'
import {
  comparableCatalogNumber,
  catalogEquivalent,
  containsCatalogToken,
  isDirectableCatalog,
  isJanCode
} from '../src/shared/catalog'

describe('shared catalog helpers', () => {
  it('collapses case, punctuation and full-width characters for comparison', () => {
    expect(comparableCatalogNumber('ＴＷＳＡ－１１３７')).toBe('TWSA1137')
    expect(comparableCatalogNumber('mar-223629')).toBe('MAR223629')
    expect(catalogEquivalent('SICC-19060', 'SICC19060')).toBe(true)
    expect(catalogEquivalent('ＳＩＣＣ－１９０６０', 'sicc-19060')).toBe(true)
    expect(catalogEquivalent('SICC-19060', 'SICC-190601')).toBe(false)
    expect(catalogEquivalent('', 'SICC-19060')).toBe(false)
    expect(catalogEquivalent(null, undefined)).toBe(false)
  })

  it('recognizes 13-digit JAN/EAN barcodes', () => {
    expect(isJanCode('4935228143702')).toBe(true)
    expect(isJanCode(' 4935228143702 ')).toBe(true)
    expect(isJanCode('493522814370')).toBe(false)
    expect(isJanCode('MAR-223629')).toBe(false)
  })

  it('only allows safe, non-barcode tokens in a product path', () => {
    expect(isDirectableCatalog('MAR-223629')).toBe(true)
    expect(isDirectableCatalog('NCS10208')).toBe(true)
    expect(isDirectableCatalog('0302753BC')).toBe(true)
    expect(isDirectableCatalog('4935228143702')).toBe(false)
    expect(isDirectableCatalog('PROT2351')).toBe(true)
    expect(isDirectableCatalog('../../evil')).toBe(false)
    expect(isDirectableCatalog('X-1?foo=1')).toBe(false)
  })

  it('matches exact catalog tokens with non-alphanumeric boundaries', () => {
    expect(containsCatalogToken('品番：TWSA-1137 発売日 1982/11/21', 'TWSA-1137')).toBe(true)
    expect(containsCatalogToken('ＴＷＳＡ－１１３７ の感想', 'TWSA-1137')).toBe(true)
    expect(containsCatalogToken('TWSA-11370 の在庫', 'TWSA-1137')).toBe(false)
    expect(containsCatalogToken('XTWSA-1137', 'TWSA-1137')).toBe(false)
    // A hyphenated suffix (カタログ番号 MAR 233851-4) still contains the token.
    expect(containsCatalogToken('MAR 233851-4 定価 ¥6,930', 'MAR-233851')).toBe(true)
    expect(containsCatalogToken('anything', 'X-1')).toBe(false)
  })
})

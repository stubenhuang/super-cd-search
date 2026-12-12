/**
 * Catalog-number helpers shared by the deterministic 智能搜索 sources.
 *
 * These deliberately do NOT normalize the *display* form of a catalog number:
 * `/product/<catalog>` only resolves with the original hyphenation, and a 13
 * digit JAN is a barcode, not a catalog number. Only equality checks and
 * text-boundary checks use the collapsed form.
 */

/** NFKC + uppercase + alnum-only, for equality and text-boundary checks. */
export function comparableCatalogNumber(value: string): string {
  return value.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** Exact equality of two catalog numbers once punctuation/case/width differ. */
export function catalogEquivalent(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  if (!a || !b) return false
  const left = comparableCatalogNumber(a)
  return left.length >= 4 && left === comparableCatalogNumber(b)
}

/** A 13-digit JAN/EAN barcode; never append one to a `/product/` URL. */
export function isJanCode(value: string): boolean {
  return /^\d{13}$/.test(value.normalize('NFKC').trim())
}

/**
 * Safe to interpolate into a product-page path. Purely numeric values are
 * excluded so a barcode can never be mistaken for a 品番.
 */
export function isDirectableCatalog(value: string): boolean {
  const trimmed = value.trim()
  return /^[A-Za-z0-9_-]{3,32}$/.test(trimmed) && !/^\d+$/.test(trimmed)
}

/** Map every comparable character back to its original index (NFKC may expand). */
export function normalizedWithIndex(text: string): { value: string; offsets: number[] } {
  const value: string[] = []
  const offsets: number[] = []
  for (let index = 0; index < text.length; index++) {
    for (const char of text[index].normalize('NFKC').toUpperCase()) {
      if (/[A-Z0-9]/.test(char)) {
        value.push(char)
        offsets.push(index)
      }
    }
  }
  return { value: value.join(''), offsets }
}

/**
 * Exact catalog-token hit with non-alphanumeric boundaries, so `TWSA-1137`
 * never matches inside `TWSA-11370`. Full-width characters and punctuation
 * between letters are handled by the NFKC normalization above.
 */
export function containsCatalogToken(text: string, catalogNumber: string): boolean {
  const needle = comparableCatalogNumber(catalogNumber)
  if (needle.length < 4) return false
  const { value, offsets } = normalizedWithIndex(text)
  let from = 0
  for (;;) {
    const hit = value.indexOf(needle, from)
    if (hit < 0) return false
    const beforeOffset = hit > 0 ? offsets[hit - 1] : -1
    const firstOffset = offsets[hit]
    const lastOffset = offsets[hit + needle.length - 1]
    const afterIndex = hit + needle.length
    const afterOffset = afterIndex < value.length ? offsets[afterIndex] : text.length
    const beforeOk = hit === 0 || firstOffset - beforeOffset > 1
    const afterOk = afterIndex >= value.length || afterOffset - lastOffset > 1
    if (beforeOk && afterOk) return true
    from = hit + 1
  }
}

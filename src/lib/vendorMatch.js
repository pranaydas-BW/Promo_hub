// Brand -> Vendor helpers (static list, kept apart from promo requests)

// Same brand spelled with different case, spaces or punctuation gets the same key
export const brandKey = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '')

export const VENDOR_SAMPLE_CSV = ['Brand name,Vendor name', 'NARS,Pretty Cosmo', 'Coach,Pretty Cosmo', 'Brand X,Vendor Y'].join('\n')

// Minimal CSV line reader: handles "quoted, values" and doubled quotes
function splitLine(line) {
  const out = []; let cur = ''; let q = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ }
      else if (ch === '"') q = false
      else cur += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur)
  return out.map(x => x.trim())
}

// text -> { rows:[{brand,vendor,line}], problems:[{line,brand,vendor,why}] }
// Needs the header "Brand name,Vendor name" (any case). If a brand appears twice the LAST row wins and is reported.
export function parseVendorCsv(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/)
  const first = lines.findIndex(l => l.trim())
  const problems = []
  if (first < 0) return { rows: [], problems: [{ line: 0, brand: '', vendor: '', why: 'File is empty' }] }
  const head = splitLine(lines[first]).map(h => h.toLowerCase().replace(/[^a-z]/g, ''))
  if (head[0] !== 'brandname' || head[1] !== 'vendorname') {
    return { rows: [], problems: [{ line: first + 1, brand: '', vendor: '', why: 'First row must be: Brand name,Vendor name' }] }
  }
  const byKey = new Map()
  for (let i = first + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const [brand = '', vendor = ''] = splitLine(lines[i])
    if (!brand) { problems.push({ line: i + 1, brand, vendor, why: 'Brand name is empty - row skipped' }); continue }
    if (!vendor) { problems.push({ line: i + 1, brand, vendor, why: 'Vendor name is empty - row skipped' }); continue }
    const key = brandKey(brand)
    if (!key) { problems.push({ line: i + 1, brand, vendor, why: 'Brand name has no letters or digits - row skipped' }); continue }
    if (byKey.has(key)) problems.push({ line: i + 1, brand, vendor, why: `Brand listed twice - this later row is used (line ${byKey.get(key).line} ignored)` })
    byKey.set(key, { brand, vendor, line: i + 1, key })
  }
  return { rows: [...byKey.values()], problems }
}

// existing: [{brand_key, vendor}] ; rows: parseVendorCsv rows -> counts and per-row result
export function diffVendors(existing, rows) {
  const have = new Map((existing || []).map(e => [e.brand_key, e.vendor]))
  const items = rows.map(r => {
    const old = have.get(r.key)
    const result = old === undefined ? 'new' : (old === r.vendor ? 'same' : 'changed')
    return { ...r, old: old === undefined ? '' : old, result }
  })
  const count = (k) => items.filter(i => i.result === k).length
  return { items, nNew: count('new'), nChanged: count('changed'), nSame: count('same') }
}

// Which brand keys belong to vendors whose name contains the search text
export function vendorBrandKeys(list, q) {
  const needle = String(q || '').toLowerCase().trim()
  const keys = new Set()
  if (!needle) return keys
  for (const v of list || []) if (String(v.vendor || '').toLowerCase().includes(needle)) keys.add(v.brand_key)
  return keys
}

// Does a promo row's brand_names (one or several brands, comma separated) hit any of the keys?
export function rowHasBrandKey(brandNames, keys) {
  if (!keys || !keys.size) return false
  return String(brandNames || '').split(',').some(b => keys.has(brandKey(b)))
}

// brand_key -> vendor, for showing a vendor pill next to a promo's brand
export function vendorMapFrom(list) {
  return new Map((list || []).map(v => [v.brand_key, v.vendor]))
}

// brand_names (one or several brands, comma separated) -> the vendor name(s) found, joined with " / " ('' if none)
export function vendorsForBrands(map, brandNames) {
  if (!map || !map.size) return ''
  const found = []
  for (const b of String(brandNames || '').split(',')) {
    const v = map.get(brandKey(b))
    if (v && !found.includes(v)) found.push(v)
  }
  return found.join(' / ')
}

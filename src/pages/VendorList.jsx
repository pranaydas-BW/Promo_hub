import { useState, useEffect, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/AuthContext'
import { parseVendorCsv, diffVendors, VENDOR_SAMPLE_CSV } from '../lib/vendorMatch'
import { Download, Upload, Search, Loader2, AlertCircle, CheckCircle } from 'lucide-react'

function downloadText(name, text) {
  const blob = new Blob([text], { type: 'text/csv' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a'); a.href = url; a.download = name; a.click()
  URL.revokeObjectURL(url)
}
const csvCell = (s) => /[",\n]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : s

export default function VendorList() {
  const { user } = useAuth()
  const [list, setList] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState('')
  const [search, setSearch] = useState('')
  const [parsed, setParsed] = useState(null) // { rows, problems, fileName }
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState(null)

  const load = async () => {
    setLoading(true); setLoadErr('')
    const all = []
    for (let from = 0; ; from += 1000) { // page past the 1000-row default limit
      const { data, error } = await supabase.from('brand_vendors').select('brand_key,brand,vendor,updated_at').order('brand').range(from, from + 999)
      if (error) { setLoadErr(error.message); break }
      all.push(...(data || []))
      if (!data || data.length < 1000) break
    }
    setList(all); setLoading(false)
  }
  useEffect(() => { load() }, [])

  const diff = useMemo(() => parsed ? diffVendors(list, parsed.rows) : null, [parsed, list])
  const vendorCount = useMemo(() => new Set(list.map(l => l.vendor)).size, [list])
  const shown = useMemo(() => {
    const q = search.toLowerCase().trim()
    return q ? list.filter(l => l.brand.toLowerCase().includes(q) || l.vendor.toLowerCase().includes(q)) : list
  }, [list, search])

  const onFile = (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setMsg(null)
    const reader = new FileReader()
    reader.onload = (evt) => setParsed({ ...parseVendorCsv(evt.target.result), fileName: file.name })
    reader.readAsText(file)
  }

  const confirm = async () => {
    if (!diff) return
    const toSave = diff.items.filter(i => i.result !== 'same')
    if (!toSave.length) { setMsg({ type: 'ok', text: 'Nothing to save - every row is already in the list.' }); setParsed(null); return }
    setSaving(true); setMsg(null)
    const now = new Date().toISOString()
    const payload = toSave.map(i => ({ brand_key: i.key, brand: i.brand, vendor: i.vendor, updated_by: user?.email || null, updated_at: now }))
    let err = null
    for (let i = 0; i < payload.length && !err; i += 500) {
      const { error } = await supabase.from('brand_vendors').upsert(payload.slice(i, i + 500), { onConflict: 'brand_key' })
      if (error) err = error
    }
    setSaving(false)
    if (err) { setMsg({ type: 'err', text: 'Not fully saved: ' + err.message }); return }
    setMsg({ type: 'ok', text: `Saved: ${diff.nNew} new, ${diff.nChanged} vendor changed.` })
    setParsed(null); load()
  }

  const canSave = diff && diff.items.some(i => i.result !== 'same')

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 fade-in">
      <Link to="/" className="text-xs font-body text-accent hover:underline">← Back to Promo Board</Link>
      <div className="mt-3 mb-6 flex flex-wrap gap-3 items-start justify-between">
        <div>
          <h1 className="font-display text-3xl font-bold text-ink">Brand → Vendor list</h1>
          <p className="text-muted text-sm font-body mt-0.5">
            {loading ? 'Loading…' : `${list.length} brands · ${vendorCount} vendor${vendorCount === 1 ? '' : 's'}`} · Search the Promo Board by vendor name to see all its brands' promos.
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button onClick={() => downloadText('brand-vendor-sample.csv', VENDOR_SAMPLE_CSV + '\n')}
            className="flex items-center gap-1.5 border border-border bg-white rounded-lg px-3.5 py-2.5 text-sm font-body hover:bg-paper">
            <Download size={14} /> Sample CSV
          </button>
          <button disabled={!list.length}
            onClick={() => downloadText('brand-vendor-list.csv', ['Brand name,Vendor name', ...list.map(l => `${csvCell(l.brand)},${csvCell(l.vendor)}`)].join('\n') + '\n')}
            className="flex items-center gap-1.5 border border-border bg-white rounded-lg px-3.5 py-2.5 text-sm font-body hover:bg-paper disabled:opacity-40">
            <Download size={14} /> Current list
          </button>
          <label className="flex items-center gap-1.5 bg-accent text-white rounded-lg px-4 py-2.5 text-sm font-body font-medium cursor-pointer hover:opacity-90">
            <Upload size={14} /> Upload CSV
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} aria-label="Upload CSV" />
          </label>
        </div>
      </div>

      {msg && (
        <div className={`mb-4 flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-body ${msg.type === 'ok' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'}`}>
          {msg.type === 'ok' ? <CheckCircle size={16} className="mt-0.5" /> : <AlertCircle size={16} className="mt-0.5" />}<span>{msg.text}</span>
        </div>
      )}
      {loadErr && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-body bg-red-50 border-red-200 text-red-800">
          <AlertCircle size={16} className="mt-0.5" /><span>Could not load the list: {loadErr}</span>
        </div>
      )}

      {parsed && (
        <div className="bg-white border border-border rounded-xl p-5 mb-5">
          <p className="text-[11px] font-mono uppercase tracking-widest text-muted mb-1">Check before saving — nothing is saved yet</p>
          <p className="text-xs text-muted font-body mb-3">{parsed.fileName}</p>
          {diff.items.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-3 text-sm font-body">
              <span className="bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg px-3 py-1.5"><b>{diff.nNew}</b> new</span>
              <span className="bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-3 py-1.5"><b>{diff.nChanged}</b> vendor changed</span>
              <span className="bg-paper border border-border text-muted rounded-lg px-3 py-1.5"><b>{diff.nSame}</b> unchanged</span>
              {parsed.problems.length > 0 && <span className="bg-orange-50 border border-orange-200 text-orange-800 rounded-lg px-3 py-1.5"><b>{parsed.problems.length}</b> need a look</span>}
            </div>
          )}
          {parsed.problems.length > 0 && (
            <ul className="mb-3 text-xs font-body text-orange-800 space-y-0.5">
              {parsed.problems.slice(0, 20).map((p, i) => <li key={i}>Line {p.line}{p.brand ? ` (${p.brand})` : ''}: {p.why}</li>)}
              {parsed.problems.length > 20 && <li>…and {parsed.problems.length - 20} more</li>}
            </ul>
          )}
          {diff.items.some(i => i.result !== 'same') && (
            <div className="max-h-64 overflow-auto border border-border rounded-lg mb-3">
              <table className="w-full text-sm font-body">
                <thead className="bg-paper sticky top-0"><tr className="text-left text-[11px] font-mono uppercase tracking-wider text-muted">
                  <th className="px-3 py-2">Brand</th><th className="px-3 py-2">Old vendor</th><th className="px-3 py-2">New vendor</th><th className="px-3 py-2">Result</th></tr></thead>
                <tbody>
                  {diff.items.filter(i => i.result !== 'same').map(i => (
                    <tr key={i.key} className="border-t border-border">
                      <td className="px-3 py-1.5 font-medium">{i.brand}</td>
                      <td className="px-3 py-1.5 text-muted">{i.old || '—'}</td>
                      <td className="px-3 py-1.5">{i.vendor}</td>
                      <td className={`px-3 py-1.5 ${i.result === 'new' ? 'text-emerald-700' : 'text-amber-700'}`}>{i.result === 'new' ? 'New' : 'Vendor changed'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-muted font-body mb-3">Brands missing from your file are left as they are. Rows listed under "need a look" are skipped.</p>
          <div className="flex gap-2">
            <button onClick={confirm} disabled={!canSave || saving}
              className="bg-accent text-white rounded-lg px-4 py-2 text-sm font-body font-medium disabled:opacity-40 flex items-center gap-2">
              {saving && <Loader2 size={14} className="animate-spin" />}
              {canSave ? `Confirm and save ${diff.nNew + diff.nChanged} row${diff.nNew + diff.nChanged === 1 ? '' : 's'}` : 'Nothing to save'}
            </button>
            <button onClick={() => setParsed(null)} className="border border-border bg-white rounded-lg px-4 py-2 text-sm font-body">Cancel</button>
          </div>
        </div>
      )}

      <div className="relative mb-3 max-w-sm">
        <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
        <input className="w-full bg-white border border-border rounded-lg pl-8 pr-3 py-2.5 text-sm font-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent/30 focus:border-accent"
          placeholder="Search brand or vendor" value={search} onChange={e => setSearch(e.target.value)} />
      </div>

      <div className="bg-white border border-border rounded-xl overflow-hidden">
        {loading ? (
          <div className="p-8 text-center text-muted"><Loader2 className="animate-spin inline" size={18} /></div>
        ) : shown.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted font-body">{list.length ? 'No match.' : 'No brands yet. Download the sample CSV, fill it and upload it.'}</p>
        ) : (
          <table className="w-full text-sm font-body">
            <thead className="bg-paper"><tr className="text-left text-[11px] font-mono uppercase tracking-wider text-muted">
              <th className="px-4 py-2.5">Brand</th><th className="px-4 py-2.5">Vendor</th></tr></thead>
            <tbody>
              {shown.map(l => (
                <tr key={l.brand_key} className="border-t border-border">
                  <td className="px-4 py-2 font-medium">{l.brand}</td><td className="px-4 py-2">{l.vendor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

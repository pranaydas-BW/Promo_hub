import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import {
  StatusBadge, CurrentStatusDot,
  STATUS_OPTIONS, CURRENT_STATUS_OPTIONS, SHOPIFY_STATUS_OPTIONS,
  CATEGORIES, STATUS_STYLES, fmtDate, exportCSV,
} from '../lib/constants.jsx'
import { canonicalStore, STORE_HINT } from '../lib/storeText'
import { Search, RefreshCw, Plus, ChevronDown, ExternalLink, Loader2, Filter, Download, RotateCcw, Pencil, History, X, Check, Upload } from 'lucide-react'
import { useAuth } from '../lib/AuthContext'
import { useSettings } from '../lib/SettingsContext'
import { StatusPanel } from '../components/StatusPanel'
import { mechanicLabel } from '../components/PromoMechanic'
import { SkuReUpload } from '../components/SkuReUpload'
import { vendorBrandKeys, rowHasBrandKey, vendorMapFrom, vendorsForBrands } from '../lib/vendorMatch'

// "Promo Closure" is not a status: this pill shows every closure request (offer type Promo Closure), whatever its status
const CLOSURE_PILL = 'Promo Closure'
const CLOSURE_STYLE = 'bg-orange-50 text-orange-700 border-orange-200'
const isClosureRow = (r) => r.offer_type === 'Promo Closure'

// Get the earliest start date from date_ranges
function getStartDate(r) {
  const ranges = Array.isArray(r.date_ranges) ? r.date_ranges : []
  const dates = ranges.map(dr => dr.from).filter(Boolean).sort()
  return dates[0] || r.date_of_entry || r.created_at?.split('T')[0] || ''
}

// Get latest end date across all date_ranges
function getEndDate(r) {
  const ranges = Array.isArray(r.date_ranges) ? r.date_ranges : []
  const dates = ranges.map(dr => dr.till).filter(Boolean).sort()
  return dates[dates.length - 1] || ''
}

// Is promo considered "active" — either not yet actioned or end date is today/future
const UNACTIONED = ['Pending', 'Under Review']
function isActivePromo(r) {
  const today = new Date().toISOString().slice(0, 10)
  if (UNACTIONED.includes(r.status)) return true
  const endDate = getEndDate(r)
  return !endDate || endDate >= today
}

// Group rows by start date, sorted ascending
function groupByStartDate(rows) {
  const groups = {}
  rows.forEach(r => {
    const d = getStartDate(r)
    if (!groups[d]) groups[d] = []
    groups[d].push(r)
  })
  return Object.entries(groups)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, items]) => ({ date, items }))
}

// Sale campaigns that are live today (Indian date). The label drops a trailing month/year,
// so "EOSS Dec 2026" shows as "EOSS".
function campaignShortName(name) {
  return String(name || '').replace(/\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}$/i, '').replace(/\s+\d{4}$/, '').trim() || String(name || '')
}
function liveCampaignsToday(campaigns) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())   // YYYY-MM-DD
  return (campaigns || [])
    .filter(c => c.start_date && c.end_date && c.start_date <= today && today <= c.end_date)
    .map(c => ({ id: c.id, label: campaignShortName(c.name), name: c.name, start: c.start_date, end: c.end_date }))
}
// Promo creation time for the CSV, always in Indian time, e.g. "14 Dec 2026 18:41"
function fmtCreatedIST(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  if (isNaN(d)) return ''
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map(x => [x.type, x.value]))
  return `${p.day} ${p.month} ${p.year} ${p.hour}:${p.minute}`
}

export default function Board() {
  const { isAdmin, user } = useAuth()
  const { hideCampaigns } = useSettings()
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [vendorList, setVendorList] = useState([]) // static Brand -> Vendor list, used only so search can find a vendor's brands
  const [fStatus, setFStatus] = useState('All')
  const [fCategory, setFCategory] = useState('All')
  const [fCurrent, setFCurrent] = useState('All')
  const [expandedId, setExpandedId] = useState(null)
  const [updatingId, setUpdatingId] = useState(null)
  const [fStore, setFStore] = useState('All')
  const [fCampaign, setFCampaign] = useState('All')
  const [fOnline, setFOnline] = useState('All')
  const [fDateFrom, setFDateFrom] = useState('')
  const [fDateTo, setFDateTo] = useState('')
  const [tier3Loaded, setTier3Loaded] = useState(false)
  const [campaigns, setCampaigns] = useState([])

  const COLS = 'id,promo_request_id,brand_names,category,store,poc_name,funded_by,offer_type,' +
    'promotion_name,promo_details,promo_mechanic,mechanic_params,assortment_type,date_ranges,status,current_status,' +
    'shopify_promo_status,ginesys_promo_id,shopify_discount_id,app_promo_id,' +
    'campaign_id,broadway_pct_split,brand_pct_split,broadway_amt_split,brand_amt_split,broadway_discount_pct,' +
    'brand_discount_pct,broadway_discount_both,brand_discount_both,discount_on,' +
    'sku_file_link,sku_file_name,rsp_file_link,rsp_file_name,' +
    'reversal_rsp_file_link,reversal_rsp_file_name,' +
    'approval_email,approval_file_name,picked_by,remark,cloned_from_id,' +
    'linked_promo_id,is_reversal,date_of_entry,post_creation_check,post_creation_check_by,post_creation_check_at,status_updated_by,status_updated_at,created_at,updated_at'

  const ACTIVE_STATUSES = ['Pending', 'Promo Creation in Progress', 'Promo Created - System', 'Selling Price Updated']

  const fetchRows = useCallback(async () => {
    setLoading(true)
    const sixtyDaysAgo = new Date()
    sixtyDaysAgo.setDate(sixtyDaysAgo.getDate() - 60)
    const cutoff = sixtyDaysAgo.toISOString()

    // Supabase returns at most 1000 rows per request, so every tier is read page by page.
    // (Without this, anything beyond the newest 1000 rows of a tier silently never appears.)
    const PAGE = 1000
    const fetchAll = async (build) => {
      const out = []
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await build()
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, from + PAGE - 1)
        if (error || !data) { console.error('Board load error', error); break }
        out.push(...data)
        if (data.length < PAGE) break
      }
      return out
    }

    // Tier 1: active promos within 60 days — show immediately
    const tier1 = await fetchAll(() => supabase.from('promo_requests').select(COLS)
      .in('status', ACTIVE_STATUSES)
      .gte('created_at', cutoff))
    setRows(tier1 || [])
    setLoading(false)

    // Tier 2: other statuses within 60 days — merge in background
    const tier2 = await fetchAll(() => supabase.from('promo_requests').select(COLS)
      .not('status', 'in', `(${ACTIVE_STATUSES.map(s => `"${s}"`).join(',')})`)
      .gte('created_at', cutoff))
    if (tier2?.length) setRows(prev => {
      const ids = new Set(prev.map(r => r.id))
      return [...prev, ...tier2.filter(r => !ids.has(r.id))]
    })

    // Tier 3: all promos older than 60 days — merge last
    const tier3 = await fetchAll(() => supabase.from('promo_requests').select(COLS)
      .lt('created_at', cutoff))
    if (tier3?.length) setRows(prev => {
      const ids = new Set(prev.map(r => r.id))
      return [...prev, ...tier3.filter(r => !ids.has(r.id))]
    })
    setTier3Loaded(true)
  }, [])


  const fetchAndDownload = useCallback(async (id, fileName, column) => {
    const { data, error } = await supabase.from('promo_requests').select(column).eq('id', id).single()
    if (error || !data?.[column]) {
      alert('Could not load file data.')
      return
    }
    downloadCsvFromData(fileName, data[column])
  }, [])

  useEffect(() => {
    fetchRows()
    supabase.from('sale_campaigns').select('*').order('start_date', { ascending: false })
      .then(({ data }) => setCampaigns(data || []))
  }, [fetchRows])

  const patch = async (id, update) => {
    setUpdatingId(id)
    await supabase.from('promo_requests').update(update).eq('id', id)
    setRows(r => r.map(x => x.id === id ? { ...x, ...update } : x))
    setUpdatingId(null)
  }

  const cloneAsOnline = async (r) => {
    const { data: newRow, error } = await supabase.from('promo_requests').insert({
      brand_names: r.brand_names,
      category: r.category,
      store: 'Online',
      poc_name: r.poc_name,
      poc_email: r.poc_email,
      funded_by: r.funded_by,
      offer_type: r.offer_type,
      promotion_name: r.promotion_name,
      promo_details: r.promo_details,
      promo_mechanic: r.promo_mechanic || null,
      mechanic_params: r.mechanic_params || null,
      assortment_type: r.assortment_type,
      date_ranges: r.date_ranges,
      campaign_id: r.campaign_id,
      broadway_pct_split: r.broadway_pct_split,
      brand_pct_split: r.brand_pct_split,
      broadway_amt_split: r.broadway_amt_split || null,
      brand_amt_split: r.brand_amt_split || null,
      discount_on: r.discount_on,
      sku_file_link: r.sku_file_link,
      sku_file_name: r.sku_file_name,
      sku_file_data: r.sku_file_data,
      rsp_file_link: r.rsp_file_link,
      rsp_file_name: r.rsp_file_name,
      approval_email: r.approval_email,
      approval_file_name: r.approval_file_name,
      status: 'Pending',
      current_status: 'Not Live',
      cloned_from_id: r.promo_request_id,
    }).select().single()
    if (error) { console.error('Clone failed:', error); alert('Failed to create online promo: ' + error.message); return }
    if (newRow) setRows(prev => [newRow, ...prev])
  }

  useEffect(() => {
    let off = false
    ;(async () => {
      const all = []
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase.from('brand_vendors').select('brand_key,vendor').range(from, from + 999)
        if (error) return // list missing or unreadable: search simply works as before
        all.push(...(data || []))
        if (!data || data.length < 1000) break
      }
      if (!off) setVendorList(all)
    })()
    return () => { off = true }
  }, [])
  const vendorKeys = vendorBrandKeys(vendorList, search)
  const vendorMap = useMemo(() => vendorMapFrom(vendorList), [vendorList])
  const liveCampaigns = useMemo(() => hideCampaigns ? [] : liveCampaignsToday(campaigns), [campaigns, hideCampaigns])

  // skipStatus=true: match every filter except the status pill (the pill numbers are counted that way)
  const matchesFilters = (r, skipStatus) => {
    const q = search.toLowerCase()
    const matchQ = !q ||
      (r.brand_names || '').toLowerCase().includes(q) ||
      (r.poc_name || '').toLowerCase().includes(q) ||
      (r.promo_request_id || '').toLowerCase().includes(q) ||
      (r.promotion_name || '').toLowerCase().includes(q) ||
      (r.promo_details || '').toLowerCase().includes(q) ||
      rowHasBrandKey(r.brand_names, vendorKeys)
    return matchQ &&
      (skipStatus || fStatus === 'All' || (fStatus === CLOSURE_PILL ? isClosureRow(r) : r.status === fStatus)) &&
      (fCategory === 'All' || r.category === fCategory) &&
      (fStore === 'All' || (r.store || '').includes(fStore)) &&
      (fCampaign === 'All' || r.campaign_id === fCampaign) &&
      (fOnline === 'All' || (fOnline === 'Online' ? (r.store || '').includes('Online') : !(r.store || '').includes('Online'))) &&
      (() => {
        if (!fDateFrom && !fDateTo) return true
        const ranges = Array.isArray(r.date_ranges) ? r.date_ranges : []
        return ranges.some(dr => {
          const from = dr.from || ''
          const till = dr.till || ''
          if (fDateFrom && fDateTo) return from <= fDateTo && till >= fDateFrom
          if (fDateFrom) return till >= fDateFrom
          if (fDateTo) return from <= fDateTo
          return true
        })
      })()
  }
  const filtered = rows.filter(r => matchesFilters(r, false))
  const facet = rows.filter(r => matchesFilters(r, true))

  // #5 — split into active (top) and past (bottom)
  const activeRows = filtered.filter(r => isActivePromo(r) && (fCurrent === 'All' || r.current_status === fCurrent))
  const pastRows = filtered.filter(r => !isActivePromo(r))
  const groupedRows = groupByStartDate(activeRows)
  const groupedPast = groupByStartDate(pastRows)

  const pastSectionRef = useRef(null)

  const counts = STATUS_OPTIONS.reduce((a, s) => ({ ...a, [s]: facet.filter(r => r.status === s).length }), { [CLOSURE_PILL]: facet.filter(isClosureRow).length })

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 fade-in">
      <div className="flex items-start justify-between mb-5">
        <div>
          <h1 className="font-display text-3xl font-bold text-ink">Promo Board</h1>
          <p className="text-muted text-sm font-body mt-0.5">{rows.length} total · {filtered.length} shown</p>
        </div>
        <div className="flex gap-2">
          <button onClick={fetchRows} className="p-2 bg-white border border-border rounded-lg hover:bg-paper transition-colors">
            <RefreshCw size={14} className="text-muted" />
          </button>
          <button
            onClick={() => {
              const toExport = (fDateFrom || fDateTo ? filtered : activeRows).flatMap(r => {
                const ranges = Array.isArray(r.date_ranges) && r.date_ranges.length > 0
                  ? r.date_ranges : [{ from: '', till: '' }]
                return ranges.map(dr => ({
                  promo_request_id: r.promo_request_id || '',
                  date_of_entry: r.date_of_entry || '',
                  promo_created_at: fmtCreatedIST(r.created_at),
                  brand_names: r.brand_names || '',
                  category: r.category || '',
                  store: r.store || '',
                  poc_name: r.poc_name || '',
                  funded_by: r.funded_by || '',
                  offer_type: r.offer_type || '',
                  promotion_name: r.promotion_name || '',
                  promo_mechanic: mechanicLabel(r.promo_mechanic),
                  promo_details: r.promo_details || '',
                  assortment_type: r.assortment_type || '',
                  broadway_discount_pct: r.broadway_discount_pct || r.broadway_discount_both || r.broadway_pct_split || '',
                  brand_discount_pct: r.brand_discount_pct || r.brand_discount_both || r.brand_pct_split || '',
                  broadway_amount_rs: r.broadway_amt_split || '',
                  brand_amount_rs: r.brand_amt_split || '',
                  valid_from: dr.from || '',
                  valid_till: dr.till || '',
                  status: r.status || '',
                  current_status: r.current_status || '',
                  shopify_promo_status: r.shopify_promo_status || '',
                  ginesys_promo_id: r.ginesys_promo_id || '',
                  app_promo_id: r.app_promo_id || '',
                  shopify_discount_id: r.shopify_discount_id || '',
                  discount_on: r.discount_on || '',
                  picked_by: r.picked_by || '',
                  remark: r.remark || '',
                  post_creation_check: r.post_creation_check || 'Not Checked',
                  post_creation_check_by: r.post_creation_check_by || '',
                  post_creation_check_at: r.post_creation_check_at || '',
                  status_updated_by: r.status_updated_by || '',
                  status_updated_at: r.status_updated_at || '',
                  sku_file_url: r.sku_file_link || '',
                  rsp_file_url: r.rsp_file_link || '',
                  approval_url: r.approval_email || '',
                }))
              })
              exportCSV(toExport, `promo-board-export-${new Date().toISOString().split('T')[0]}.csv`)
            }}
            disabled={!filtered.length || !tier3Loaded}
            title={!tier3Loaded ? 'Still loading older promos — please wait' : ''}
            className="flex items-center gap-1.5 bg-white border border-border text-sm font-body px-3 py-2 rounded-lg hover:bg-paper disabled:opacity-40 transition-colors">
            <Download size={14} className="text-muted" /> {tier3Loaded ? 'Export CSV' : 'Loading...'}
          </button>
          <Link to="/new" className="flex items-center gap-1.5 bg-accent text-white text-sm font-body font-medium px-4 py-2 rounded-lg hover:bg-orange-700 transition-colors">
            <Plus size={13} /> New Request
          </Link>
        </div>
      </div>

      {/* Status pills */}
      <div className="flex flex-wrap gap-1.5 mb-4">
        {['All', ...STATUS_OPTIONS, CLOSURE_PILL].map(s => (
          <button key={s} onClick={() => setFStatus(s)} title={s === CLOSURE_PILL ? 'Only promo closure requests' : undefined}
            className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-mono uppercase tracking-wide border transition-all ${
              fStatus === s
                ? s === 'All' ? 'bg-ink text-white border-ink' : `${s === CLOSURE_PILL ? CLOSURE_STYLE : STATUS_STYLES[s]} border`
                : 'bg-white border-border text-muted hover:text-ink'
            }`}>
            {s}<span className="opacity-50 ml-0.5">({s === 'All' ? facet.length : (counts[s] || 0)})</span>
          </button>
        ))}
      </div>



      {/* Scroll to Past shortcut */}
      {groupedPast.length > 0 && (
        <div className="flex mb-3">
          <button
            onClick={() => pastSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono border border-border bg-white text-muted hover:text-ink hover:border-ink transition-colors">
            ↓ Past &amp; Closed ({pastRows.length})
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-2 mb-5">
        <div className="relative flex-1">
          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input className="w-full bg-white border border-border rounded-lg pl-8 pr-3 py-2 text-sm font-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent/20 focus:border-accent"
            placeholder="Search brand, vendor, POC, promo ID…"
            value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        <select className="bg-white border border-border rounded-lg px-3 py-2 text-sm font-body focus:outline-none focus:ring-2 focus:ring-accent/20 sm:w-52"
          value={fCategory} onChange={e => setFCategory(e.target.value)}>
          <option value="All">All Categories</option>
          {CATEGORIES.map(c => <option key={c}>{c}</option>)}
        </select>
        <select className="bg-white border border-border rounded-lg px-3 py-2 text-sm font-body focus:outline-none focus:ring-2 focus:ring-accent/20 sm:w-36"
          value={fCurrent} onChange={e => setFCurrent(e.target.value)}>
          <option value="All">All Live Status</option>
          <option>Active</option>
          <option>Not Live</option>
        </select>
      </div>

      {/* Date range + Store + Campaign filters */}
      <div className="flex flex-wrap gap-2 mb-5">
        <div className="flex items-center gap-1.5 bg-white border border-border rounded-lg px-3 py-2 text-sm font-body">
          <span className="text-[10px] font-mono text-muted uppercase">From</span>
          <input type="date" className="text-sm font-body focus:outline-none bg-transparent"
            value={fDateFrom} onChange={e => setFDateFrom(e.target.value)} />
        </div>
        <div className="flex items-center gap-1.5 bg-white border border-border rounded-lg px-3 py-2 text-sm font-body">
          <span className="text-[10px] font-mono text-muted uppercase">To</span>
          <input type="date" className="text-sm font-body focus:outline-none bg-transparent"
            value={fDateTo} onChange={e => setFDateTo(e.target.value)} />
        </div>
        <select className="bg-white border border-border rounded-lg px-3 py-2 text-sm font-body focus:outline-none focus:ring-2 focus:ring-accent/20"
          value={fStore} onChange={e => setFStore(e.target.value)}>
          <option value="All">All Stores</option>
          {['VK, Delhi', 'BH, Hyderabad', 'Pune', 'Mumbai', 'Online'].map(s => <option key={s}>{s}</option>)}
        </select>
        <select className="bg-white border border-border rounded-lg px-3 py-2 text-sm font-body focus:outline-none focus:ring-2 focus:ring-accent/20"
          value={fOnline} onChange={e => setFOnline(e.target.value)}>
          <option value="All">All Channels</option>
          <option value="Online">Online</option>
          <option value="Offline">Offline</option>
        </select>
        {!hideCampaigns && campaigns.length > 0 && (
          <select className="bg-white border border-border rounded-lg px-3 py-2 text-sm font-body focus:outline-none focus:ring-2 focus:ring-accent/20"
            value={fCampaign} onChange={e => setFCampaign(e.target.value)}>
            <option value="All">All Campaigns</option>
            {campaigns.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        {(fDateFrom || fDateTo || fStore !== 'All' || fCampaign !== 'All' || fOnline !== 'All') && (
          <button onClick={() => { setFDateFrom(''); setFDateTo(''); setFStore('All'); setFCampaign('All'); setFOnline('All') }}
            className="px-3 py-2 text-xs font-mono text-muted hover:text-danger border border-border bg-white rounded-lg transition-colors">
            ✕ Clear
          </button>
        )}
      </div>

      {loading ? (
        <div className="flex justify-center items-center h-48 gap-2 text-muted">
          <Loader2 size={18} className="animate-spin" /><span className="text-sm">Loading…</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-20 text-muted">
          <Filter size={26} className="mx-auto mb-2 opacity-30" />
          <p className="text-sm">No requests match your filters.</p>
        </div>
      ) : activeRows.length === 0 && pastRows.length === 0 ? (
        <div className="text-center py-20 text-muted">
          <Filter size={26} className="mx-auto mb-2 opacity-30" />
          <p className="text-sm">No requests match your filters.</p>
        </div>
      ) : (
        // #5 — Date-grouped board view
        <div className="space-y-6">
          {groupedRows.map(({ date, items }) => (
            <div key={date}>
              {/* Date group header */}
              <div className="flex items-center gap-3 mb-2">
                <div className="flex items-center gap-2 bg-ink text-white px-3 py-1 rounded-full">
                  <span className="text-[11px] font-mono font-bold tracking-wider">
                    {date ? fmtDate(date) : 'No Date'}
                  </span>
                  <span className="text-[10px] opacity-60">·</span>
                  <span className="text-[10px] font-mono opacity-70">{items.length} promo{items.length > 1 ? 's' : ''}</span>
                </div>
                <div className="flex-1 h-px bg-border" />
              </div>

              {/* Rows for this date */}
              <div className="space-y-2">
                {items.map(r => (
                  <PromoRow key={r.id} row={r}
                    expanded={expandedId === r.id}
                    onToggle={() => setExpandedId(expandedId === r.id ? null : r.id)}
                    onPatch={patch} updating={updatingId === r.id}
                    isAdmin={isAdmin}
                    allRows={rows}
                    userEmail={user?.email}
                    vendorMap={vendorMap}
                    liveCampaigns={liveCampaigns}
                    onClone={cloneAsOnline} />
                ))}
              </div>
            </div>
          ))}

          {/* Past Promos section */}
          {groupedPast.length > 0 && (
            <div className="mt-8" ref={pastSectionRef}>
              <div className="flex items-center gap-3 mb-4">
                <div className="flex items-center gap-2 bg-gray-300 text-gray-600 px-3 py-1 rounded-full">
                  <span className="text-[11px] font-mono font-bold tracking-wider">Past Promos</span>
                  <span className="text-[10px] opacity-60">·</span>
                  <span className="text-[10px] font-mono opacity-70">{pastRows.length} promo{pastRows.length !== 1 ? 's' : ''}</span>
                </div>
                <div className="flex-1 h-px bg-border" />
              </div>
              <div className="space-y-6 opacity-60">
                {groupedPast.map(({ date, items }) => (
                  <div key={date}>
                    <div className="flex items-center gap-3 mb-2">
                      <div className="flex items-center gap-2 bg-gray-400 text-white px-3 py-1 rounded-full">
                        <span className="text-[11px] font-mono font-bold tracking-wider">
                          {date ? fmtDate(date) : 'No Date'}
                        </span>
                        <span className="text-[10px] opacity-60">·</span>
                        <span className="text-[10px] font-mono opacity-70">{items.length} promo{items.length > 1 ? 's' : ''}</span>
                      </div>
                      <div className="flex-1 h-px bg-border" />
                    </div>
                    <div className="space-y-2">
                      {items.map(r => (
                        <PromoRow key={r.id} row={r}
                          expanded={expandedId === r.id}
                          onToggle={() => setExpandedId(expandedId === r.id ? null : r.id)}
                          onPatch={patch} updating={updatingId === r.id}
                          isAdmin={isAdmin}
                          allRows={rows}
                          userEmail={user?.email}
                          vendorMap={vendorMap}
                          liveCampaigns={liveCampaigns}
                          onClone={cloneAsOnline} />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <div className="mt-10 pt-4 border-t border-border text-right">
        <Link to="/vendors" className="text-xs font-body text-muted hover:text-accent hover:underline">Brand → Vendor list · view &amp; upload</Link>
      </div>
    </div>
  )
}

function PromoRow({ row: r, expanded, onToggle, onPatch, updating, isAdmin, allRows, userEmail, onClone, vendorMap, liveCampaigns }) {
  const vendor = vendorsForBrands(vendorMap, r.brand_names)
  // Campaign tag: anyone can add or remove a campaign that is live today (saved in campaign_id)
  const toggleCampaign = async (e, c) => {
    e.stopPropagation()
    const has = r.campaign_id === c.id
    if (!has && r.campaign_id && !window.confirm(`This promo is already in another campaign. Replace it with ${c.name}?`)) return
    const next = has ? null : c.id
    const { data, error } = await supabase.from('promo_requests').update({ campaign_id: next }).eq('id', r.id).select('id')
    if (error || !data || !data.length) { alert('Could not update the campaign' + (error ? ': ' + error.message : '. You may not have permission.')); return }
    onPatch(r.id, { campaign_id: next })
  }
  const ranges = Array.isArray(r.date_ranges) ? r.date_ranges : []
  const first = ranges[0] || {}

  // #5 — Auto-compute Expired: if status is a "created" state and all date ranges are past
  const todayStr = new Date().toISOString().split('T')[0]
  const isCreatedStatus = ['Promo Created - System', 'Selling Price Updated'].includes(r.status)
  const allExpired = ranges.length > 0 && ranges.every(dr => dr.till && dr.till < todayStr)
  const effectiveCurrentStatus = isCreatedStatus && allExpired ? 'Expired' : r.current_status

  // #3 — detect RSP reversal entries
  const isRSPReversal = r.offer_type === 'RSP Update' && r.is_reversal === true
  // #4 — detect closure entries
  const isClosure = r.offer_type === 'Promo Closure'

  // #3 — execution date is the start date of reversal
  const reversalExecutionDate = isRSPReversal
    ? (ranges[0]?.from || '')
    : null

  const today = new Date().toISOString().split('T')[0]
  const reversalIsUpcoming = reversalExecutionDate && reversalExecutionDate > today
  const reversalIsDue = reversalExecutionDate && reversalExecutionDate <= today

  return (
    <div className={`bg-white border rounded-xl transition-all ${
      isClosure
        ? 'border-red-300 bg-red-50/30 shadow-sm'
        : isRSPReversal
          ? reversalIsUpcoming
            ? 'border-purple-300 bg-purple-50/30 shadow-sm'
            : 'border-orange-300 bg-orange-50/30 shadow-sm'
          : expanded
            ? 'border-accent/40 shadow-sm'
            : 'border-border hover:shadow-sm'
    }`}>
      <button className="w-full text-left px-5 py-3.5 flex items-center gap-3 flex-wrap sm:flex-nowrap" onClick={onToggle}>
        <span className="font-mono text-[11px] text-muted shrink-0 w-12">{r.promo_request_id || '—'}</span>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            {/* #3 — RSP reversal badge */}
            {isRSPReversal && (
              <span className={`inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded-full border shrink-0 ${
                reversalIsUpcoming
                  ? 'bg-purple-100 text-purple-700 border-purple-300'
                  : 'bg-orange-100 text-orange-700 border-orange-300'
              }`}>
                <RotateCcw size={8} />
                RSP REVERSE
              </span>
            )}
            {/* #4 — Closure badge */}
            {isClosure && (
              <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded-full border shrink-0 bg-red-100 text-red-700 border-red-300">
                🔴 CLOSURE
              </span>
            )}
            {/* Online tag */}
            {(r.store || '') === 'Online' && (
              <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded-full border shrink-0 bg-blue-100 text-blue-700 border-blue-300">
                🌐 ONLINE
              </span>
            )}

            <p className="font-display font-semibold text-sm text-ink truncate">{r.brand_names}</p>
            {!isClosure && (liveCampaigns || []).map(c => r.campaign_id === c.id ? (
              <span role="button" tabIndex={0} key={c.id} onClick={e => toggleCampaign(e, c)} title={`${c.name} · ${c.start} to ${c.end} — click to remove`}
                className="inline-flex items-center gap-0.5 text-[10px] font-mono font-bold px-1.5 py-0.5 rounded-full border shrink-0 bg-fuchsia-100 text-fuchsia-700 border-fuchsia-300 hover:bg-fuchsia-200">
                {c.label} <X size={8} />
              </span>
            ) : (
              <span role="button" tabIndex={0} key={c.id} onClick={e => toggleCampaign(e, c)} title={`Add to ${c.name} (${c.start} to ${c.end})`}
                className="inline-flex items-center text-[10px] font-mono px-1.5 py-0.5 rounded-full border border-dashed shrink-0 text-muted border-border hover:text-fuchsia-700 hover:border-fuchsia-300 hover:bg-fuchsia-50">
                + {c.label}
              </span>
            ))}
            {vendor && (
              <span title={`Vendor: ${vendor}`} className="inline-block text-[10px] font-mono px-1.5 py-0.5 rounded-full border shrink-0 max-w-[160px] truncate bg-amber-50 text-amber-800 border-amber-200">
                {vendor}
              </span>
            )}
          </div>
          <p className="text-[11px] text-muted truncate">{r.category}</p>
        </div>

        <div className="hidden lg:block flex-1 min-w-0">
          <p className="text-xs font-body text-ink truncate">{r.promotion_name || r.promo_details}</p>
        </div>

        {/* #3 — highlight execution date for reversals */}
        <div className="hidden md:flex items-center gap-1 text-[11px] shrink-0 w-44">
          {isRSPReversal && reversalExecutionDate ? (
            <div className="flex flex-col">
              <span className={`font-mono font-bold text-xs ${reversalIsUpcoming ? 'text-purple-700' : 'text-orange-700'}`}>
                Execute: {fmtDate(reversalExecutionDate)}
              </span>
              {reversalIsUpcoming && (
                <span className="text-[10px] text-purple-500">Do not execute before this date</span>
              )}
              {reversalIsDue && (
                <span className="text-[10px] text-orange-600 font-medium">⚠ Due for execution</span>
              )}
            </div>
          ) : (
            <span className="text-muted">
              {first.from ? `${fmtDate(first.from)} → ${fmtDate(first.till)}` : '—'}
              {ranges.length > 1 && <span className="text-accent ml-1 font-mono">+{ranges.length - 1}</span>}
            </span>
          )}
        </div>

        <div className="hidden lg:block text-[11px] text-muted shrink-0 w-24 truncate">{r.poc_name}</div>
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
          <StatusBadge status={r.status} />
          <CurrentStatusDot status={effectiveCurrentStatus} />
          {(r.store || '') !== 'Online' && (
            <InlineCloneButton row={r} onClone={onClone} />
          )}
        </div>

        <ChevronDown size={13} className={`text-muted shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>

      {expanded && (
        <div className="px-5 pb-5 border-t border-border pt-4 space-y-5 fade-in">
          {/* #3 — RSP reversal callout banner */}
          {isRSPReversal && (
            <div className={`rounded-lg px-4 py-3 border ${
              reversalIsUpcoming
                ? 'bg-purple-50 border-purple-300'
                : 'bg-orange-50 border-orange-300'
            }`}>
              <div className="flex items-center gap-2 mb-1">
                <RotateCcw size={14} className={reversalIsUpcoming ? 'text-purple-600' : 'text-orange-600'} />
                <p className={`text-sm font-display font-bold ${reversalIsUpcoming ? 'text-purple-800' : 'text-orange-800'}`}>
                  RSP Update Reversal
                </p>
              </div>
              <p className={`text-xs font-body ${reversalIsUpcoming ? 'text-purple-700' : 'text-orange-700'}`}>
                <span className="font-semibold">Execution date: </span>
                <span className={`font-mono font-bold ${reversalIsUpcoming ? 'text-purple-800' : 'text-orange-800'}`}>
                  {fmtDate(reversalExecutionDate)}
                </span>
              </p>
              {reversalIsUpcoming && (
                <p className="text-xs text-purple-600 mt-1 font-medium">
                  ⚠ Do NOT execute this reversal before {fmtDate(reversalExecutionDate)}
                </p>
              )}
              {reversalIsDue && (
                <p className="text-xs text-orange-600 mt-1 font-medium">
                  ✓ This reversal is due — proceed with execution
                </p>
              )}
              {r.linked_promo_id && (
                <p className="text-xs text-muted mt-1">
                  Linked to original promo: <span className="font-mono font-bold">{r.linked_promo_id}</span>
                </p>
              )}
            </div>
          )}

          {/* Detail grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
            {[
              ['Promo Request ID', r.promo_request_id],
              ['Cloned From', r.cloned_from_id],
              ['Ginesys Promo ID', r.ginesys_promo_id],
              ['Shopify Discount ID', r.shopify_discount_id],
              ['Promotion Name', r.promotion_name],
              ['Promo Mechanic', mechanicLabel(r.promo_mechanic)],
              ['Type of Offer', r.offer_type],
              ['Live Status', effectiveCurrentStatus],
              ['Status Updated By', r.status_updated_by ? `${r.status_updated_by.split('@')[0]} · ${r.status_updated_at ? new Date(r.status_updated_at).toLocaleDateString('en-IN', { day:'numeric', month:'short', year:'2-digit' }) : ''}` : null],
              ['Funded By', r.funded_by],
              ['Assortment Type', r.assortment_type],
              ['Store', r.store],
              ['Broadway Discount %', r.broadway_discount_pct || r.broadway_discount_both],
              ['Brand Discount %', r.brand_discount_pct || r.brand_discount_both],
              ['Broadway funds (₹)', r.broadway_amt_split ? `₹${r.broadway_amt_split}` : null],
              ['Brand funds (₹)', r.brand_amt_split ? `₹${r.brand_amt_split}` : null],
              ['Discount On', r.discount_on || (r.offer_type === 'Promotion' ? 'Not set' : null)],
              ['POC', r.poc_name],
            ].filter(([, v]) => v).map(([l, v]) => (
              <div key={l}>
                <p className="text-[10px] font-mono uppercase tracking-widest text-muted mb-0.5">{l}</p>
                <p className="text-sm font-body text-ink">{v}</p>
              </div>
            ))}
          </div>

          {r.promo_details && (
            <div>
              <p className="text-[10px] font-mono uppercase tracking-widest text-muted mb-0.5">Promotion Details</p>
              <p className="text-sm font-body text-ink whitespace-pre-wrap">{r.promo_details}</p>
            </div>
          )}

          {/* Discount On — prominent for Promotions */}
          {r.offer_type === 'Promotion' && (
            <div className="flex items-center gap-2">
              <p className="text-[10px] font-mono uppercase tracking-widest text-muted">Discount On</p>
              {r.discount_on ? (
                <span className="inline-flex items-center px-3 py-1 rounded-full text-xs font-mono font-bold bg-blue-100 text-blue-700 border border-blue-200">
                  {r.discount_on}
                </span>
              ) : (
                <span className="text-xs text-muted italic">Not set</span>
              )}
            </div>
          )}

          {/* Date ranges */}
          {ranges.length > 0 && (
            <div>
              <p className="text-[10px] font-mono uppercase tracking-widest text-muted mb-2">
                {isRSPReversal ? 'Execution Date' : 'Date Ranges'}
              </p>
              <div className="flex flex-wrap gap-2">
                {ranges.map((dr, i) => (
                  <div key={i} className={`border rounded-lg px-3 py-2 text-xs font-body ${
                    isRSPReversal ? 'bg-purple-50 border-purple-200' : 'bg-paper border-border'
                  }`}>
                    <span className="font-medium">{fmtDate(dr.from)} → {fmtDate(dr.till)}</span>
                    {dr.stores?.length > 0 && <span className="text-muted ml-2">({dr.stores.join(', ')})</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Links & Files */}
          <div className="flex flex-wrap gap-4">
            <div className="flex flex-wrap gap-4">
              {r.approval_email && (
                <div>
                  <p className="text-[10px] font-mono uppercase tracking-widest text-muted mb-1.5">Brand Approval</p>
                  {r.approval_email.match(/\.(jpg|jpeg|png|webp)$/i) ? (
                    <a href={r.approval_email} target="_blank" rel="noreferrer">
                      <img src={r.approval_email} alt="Approval screenshot"
                        className="max-h-48 rounded-lg border border-border object-contain hover:opacity-80 transition-opacity" />
                    </a>
                  ) : (
                    <ELink href={r.approval_email} label={r.approval_file_name || 'View Approval'} />
                  )}
                </div>
              )}

              <div className="flex flex-wrap gap-4">
                {/* ── Offline / RSP Files ───────────────────────────── */}
                {((!isRSPReversal && r.offer_type !== 'RSP Update' && (r.sku_file_link || r.sku_file_name || r.assortment_type === 'Selected SKUs')) ||
                  (r.offer_type === 'RSP Update' && !isRSPReversal && (r.rsp_file_link || r.rsp_file_name)) ||
                  (isRSPReversal && (r.rsp_file_link || r.rsp_file_name))) && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-widest text-purple-500 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-purple-400 inline-block" /> Offline
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {/* Promotion SKU file */}
                      {!isRSPReversal && r.offer_type !== 'RSP Update' && r.sku_file_link && <ELink href={r.sku_file_link} label="SKU File" />}
                      {!isRSPReversal && r.offer_type !== 'RSP Update' && r.sku_file_name && (
                        <button onClick={() => fetchAndDownload(r.id, r.sku_file_name, 'sku_file_data')}
                          className="flex items-center gap-1.5 text-xs font-body text-accent hover:underline">
                          <Download size={11} /> {r.sku_file_name}
                        </button>
                      )}
                      {isAdmin && !isRSPReversal && r.offer_type !== 'RSP Update' && r.sku_file_name && !r.sku_file_link && (
                        <SkuReUpload row={r} onPatch={onPatch} />
                      )}
                      {r.assortment_type === 'Selected SKUs' && !r.sku_file_link && !r.sku_file_name && (
                        <span className="flex items-center gap-1 text-[11px] font-body text-warning bg-amber-50 border border-amber-200 px-2 py-1 rounded-lg">
                          ⚠ No SKU file uploaded
                        </span>
                      )}
                      {/* RSP file */}
                      {r.offer_type === 'RSP Update' && !isRSPReversal && r.rsp_file_link && <ELink href={r.rsp_file_link} label="RSP File" />}
                      {r.offer_type === 'RSP Update' && !isRSPReversal && r.rsp_file_name && (
                        <button onClick={() => fetchAndDownload(r.id, r.rsp_file_name, 'rsp_file_data')}
                          className="flex items-center gap-1.5 text-xs font-body text-accent hover:underline">
                          <Download size={11} /> {r.rsp_file_name}
                        </button>
                      )}
                      {/* Reversal file */}
                      {isRSPReversal && r.rsp_file_link && <ELink href={r.rsp_file_link} label="Reversal RSP File" />}
                      {isRSPReversal && r.rsp_file_name && (
                        <button onClick={() => fetchAndDownload(r.id, r.rsp_file_name, 'rsp_file_data')}
                          className="flex items-center gap-1.5 text-xs font-body text-accent hover:underline">
                          <Download size={11} /> {r.rsp_file_name}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* ── Online SKU Files ──────────────────────────────── */}
                {(r.store || '') === 'Online' && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[10px] font-mono uppercase tracking-widest text-blue-500 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-blue-400 inline-block" /> Online
                    </span>
                    <div className="flex flex-wrap gap-2">
                      <OnlineBarcodeButton
                        row={r}
                        label="⬇ App SKU File"
                        sheetId="1G0HEfYQHyPMt0SiBMqEZSVq1pOhUKBmzeuxzPILpFy4"
                        tabName="barcodes <> brand"
                        barcodeCol="A"
                        brandCol="B"
                        filterCols={false}
                      />
                      <OnlineBarcodeButton
                        row={r}
                        label="⬇ Shopify SKU File"
                        sheetId="1vKBMLuDD9D50RffQHnwJ5P3SQCOQoFgz5QuVYDLIoHA"
                        tabName="Shopify_Catalog"
                        barcodeCol="V"
                        brandCol="E"
                        filterCols={true}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {r.remark && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-sm font-body text-amber-800">
              💬 {r.remark}
            </div>
          )}

          {/* Post-creation check — visible to all, editable by admin */}
          <div className="flex items-center gap-3 px-1 py-2">
            <span className="text-[10px] font-mono uppercase tracking-widest text-muted">Post-Creation Check</span>
            {isAdmin ? (
              <select
                value={r.post_creation_check || 'Not Checked'}
                onChange={async e => {
                  await onPatch(r.id, {
                    post_creation_check: e.target.value,
                    post_creation_check_by: userEmail || '',
                    post_creation_check_at: new Date().toISOString(),
                  })
                }}
                className={`text-xs font-body px-2 py-1 rounded-lg border focus:outline-none ${
                  r.post_creation_check === 'Checked' ? 'bg-green-50 border-green-200 text-green-700' :
                  r.post_creation_check === 'Issues Found' ? 'bg-red-50 border-red-200 text-red-700' :
                  'bg-paper border-border text-muted'
                }`}>
                <option value="Not Checked">Not Checked</option>
                <option value="Checked">Checked ✓</option>
                <option value="Issues Found">Issues Found</option>
              </select>
            ) : (
              <span className={`text-xs font-body px-2 py-1 rounded-lg border ${
                r.post_creation_check === 'Checked' ? 'bg-green-50 border-green-200 text-green-700' :
                r.post_creation_check === 'Issues Found' ? 'bg-red-50 border-red-200 text-red-700' :
                'bg-paper border-border text-muted'
              }`}>
                {r.post_creation_check || 'Not Checked'}
              </span>
            )}
            {r.post_creation_check_by && (
              <span className="text-[10px] text-muted font-body">
                by {r.post_creation_check_by.split('@')[0]} · {r.post_creation_check_at ? new Date(r.post_creation_check_at).toLocaleDateString('en-IN', { day:'numeric', month:'short' }) : ''}
              </span>
            )}
          </div>
          {isAdmin && (
            <EditPanel row={r} onPatch={onPatch} isAdmin={isAdmin} userEmail={userEmail} />
          )}
          {isAdmin && (
            <StatusPanel row={r} onPatch={onPatch} updating={updating} allRows={allRows} userEmail={userEmail} />
          )}

        </div>
      )}
    </div>
  )
}

function downloadCsvFromData(fileName, jsonData) {
  try {
    const rows = typeof jsonData === 'string' ? JSON.parse(jsonData) : jsonData
    if (!rows?.length) return
    const headers = Object.keys(rows[0])
    const lines = [
      headers.join(','),
      ...rows.map(r => headers.map(h => {
        const v = r[h] == null ? '' : String(r[h])
        return v.includes(',') || v.includes('"') ? `"${v.replace(/"/g, '""')}"` : v
      }).join(','))
    ]
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a'); a.href = url; a.download = fileName; a.click()
    URL.revokeObjectURL(url)
  } catch (e) { console.error('CSV download error', e) }
}

function ELink({ href, label }) {
  return (
    <a href={href} target="_blank" rel="noreferrer"
      className="flex items-center gap-1.5 text-xs font-body text-accent hover:underline">
      <ExternalLink size={11} /> {label}
    </a>
  )
}

function EditPanel({ row: r, onPatch, isAdmin, userEmail }) {
  const [open, setOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [editHistory, setEditHistory] = useState([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [draft, setDraft] = useState({
    promo_details: r.promo_details || '',
    store: r.store || '',
    date_ranges: Array.isArray(r.date_ranges) ? r.date_ranges.map(dr => ({ from: dr.from || '', till: dr.till || '' })) : [],
  })
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [storeErr, setStoreErr] = useState('')

  const isDirty =
    draft.promo_details !== (r.promo_details || '') ||
    draft.store !== (r.store || '') ||
    JSON.stringify(draft.date_ranges) !== JSON.stringify(r.date_ranges || [])

  const handleSave = async () => {
    // A hand-typed Store is tidied into the standard form; one with no recognisable store is refused
    const storeEdited = draft.store !== (r.store || '')
    const newStore = storeEdited ? canonicalStore(draft.store) : (r.store || '')
    if (storeEdited && !newStore) { setStoreErr(`Store must include at least one of: ${STORE_HINT}`); return }
    setStoreErr('')
    setSaving(true)
    const changes = []
    if (draft.promo_details !== (r.promo_details || '')) {
      changes.push({ promo_request_id: r.promo_request_id, field_name: 'promo_details', old_value: r.promo_details || '', new_value: draft.promo_details, edited_by: userEmail })
    }
    if (newStore !== (r.store || '')) {
      changes.push({ promo_request_id: r.promo_request_id, field_name: 'store', old_value: r.store || '', new_value: newStore, edited_by: userEmail })
    }
    const dateRangesChanged = JSON.stringify(draft.date_ranges) !== JSON.stringify(r.date_ranges || [])
    if (dateRangesChanged) {
      changes.push({ promo_request_id: r.promo_request_id, field_name: 'date_ranges', old_value: JSON.stringify(r.date_ranges || []), new_value: JSON.stringify(draft.date_ranges), edited_by: userEmail })
    }
    if (changes.length) {
      await supabase.from('promo_edits').insert(changes)
      await onPatch(r.id, { promo_details: draft.promo_details, store: newStore, ...(dateRangesChanged ? { date_ranges: draft.date_ranges } : {}) })
    }
    setSaving(false)
    setSaved(true)
    setOpen(false)
    setTimeout(() => setSaved(false), 2000)
  }

  const loadHistory = async () => {
    setHistoryLoading(true)
    const { data } = await supabase
      .from('promo_edits')
      .select('*')
      .eq('promo_request_id', r.promo_request_id)
      .order('edited_at', { ascending: false })
    setEditHistory(data || [])
    setHistoryLoading(false)
  }

  const toggleHistory = () => {
    if (!historyOpen) loadHistory()
    setHistoryOpen(h => !h)
  }

  if (!isAdmin) return null

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3">
        <button
          onClick={() => setOpen(o => !o)}
          className="flex items-center gap-1.5 text-[11px] font-body text-muted hover:text-ink transition-colors"
        >
          <Pencil size={11} />
          {open ? 'Cancel Edit' : 'Edit Fields'}
        </button>
        <button
          onClick={toggleHistory}
          className="flex items-center gap-1.5 text-[11px] font-body text-muted hover:text-ink transition-colors"
        >
          <History size={11} />
          Edit History
        </button>
        {saved && <span className="text-[11px] text-success">✓ Saved</span>}
      </div>

      {open && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 space-y-3 fade-in">
          <p className="text-[11px] font-mono uppercase tracking-widest text-blue-700">Edit Fields</p>
          <div>
            <label className="text-[10px] font-mono uppercase text-muted mb-1 block">Promotion Details</label>
            <textarea
              className="w-full bg-white border border-border rounded-lg px-2.5 py-2 text-xs font-body focus:outline-none focus:ring-2 focus:ring-accent/20 resize-none"
              rows={3}
              value={draft.promo_details}
              onChange={e => setDraft(d => ({ ...d, promo_details: e.target.value }))}
            />
          </div>
          <div>
            <label className="text-[10px] font-mono uppercase text-muted mb-1 block">Store</label>
            <input
              className="w-full bg-white border border-border rounded-lg px-2.5 py-2 text-xs font-body focus:outline-none focus:ring-2 focus:ring-accent/20"
              value={draft.store}
              onChange={e => { setStoreErr(''); setDraft(d => ({ ...d, store: e.target.value })) }}
            />
            <p className="text-[10px] font-body text-muted mt-1">Use: {STORE_HINT} (separate with commas). Other spellings are tidied up when you save.</p>
            {storeErr && <p className="text-[11px] font-body text-danger mt-1">{storeErr}</p>}
          </div>
          <div>
            <label className="text-[10px] font-mono uppercase text-muted mb-1 block">Date Ranges</label>
            <div className="space-y-2">
              {draft.date_ranges.map((dr, i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="text-[10px] text-muted font-mono w-4">{i + 1}</span>
                  <input type="date" value={dr.from}
                    onChange={e => setDraft(d => ({ ...d, date_ranges: d.date_ranges.map((x, j) => j === i ? { ...x, from: e.target.value } : x) }))}
                    className="bg-white border border-border rounded-lg px-2 py-1 text-xs font-body focus:outline-none focus:ring-2 focus:ring-accent/20" />
                  <span className="text-muted text-xs">→</span>
                  <input type="date" value={dr.till}
                    onChange={e => setDraft(d => ({ ...d, date_ranges: d.date_ranges.map((x, j) => j === i ? { ...x, till: e.target.value } : x) }))}
                    className="bg-white border border-border rounded-lg px-2 py-1 text-xs font-body focus:outline-none focus:ring-2 focus:ring-accent/20" />
                  {draft.date_ranges.length > 1 && (
                    <button onClick={() => setDraft(d => ({ ...d, date_ranges: d.date_ranges.filter((_, j) => j !== i) }))}
                      className="text-danger text-xs hover:opacity-70">✕</button>
                  )}
                </div>
              ))}
              <button onClick={() => setDraft(d => ({ ...d, date_ranges: [...d.date_ranges, { from: '', till: '' }] }))}
                className="text-[11px] text-accent hover:underline font-body">+ Add date range</button>
            </div>
          </div>
          {isDirty && (
            <button
              onClick={handleSave}
              disabled={saving}
              className="flex items-center gap-1.5 bg-accent text-white text-xs font-body px-3 py-1.5 rounded-lg hover:bg-orange-700 disabled:opacity-50 transition-colors"
            >
              {saving ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          )}
        </div>
      )}

      {historyOpen && (
        <div className="bg-paper border border-border rounded-lg p-4 space-y-3 fade-in">
          <p className="text-[11px] font-mono uppercase tracking-widest text-muted">Edit History</p>
          {historyLoading ? (
            <div className="flex items-center gap-2 text-muted text-xs">
              <Loader2 size={12} className="animate-spin" /> Loading…
            </div>
          ) : editHistory.length === 0 ? (
            <p className="text-xs text-muted">No edits recorded.</p>
          ) : (
            <div className="space-y-2">
              {editHistory.map((e, i) => (
                <div key={i} className="text-[11px] font-body border-b border-border pb-2 last:border-0">
                  <div className="flex items-center justify-between mb-0.5">
                    <span className="font-medium text-ink capitalize">{e.field_name.replace('_', ' ')}</span>
                    <span className="font-mono text-muted">
                      {new Date(e.edited_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  <span className="text-muted">by </span>
                  <span className="font-medium text-ink">{e.edited_by?.split('@')[0]}</span>
                  <div className="mt-1 flex gap-2">
                    <span className="bg-red-50 text-red-600 px-1.5 py-0.5 rounded text-[10px] line-through">{e.old_value || '—'}</span>
                    <span className="text-muted">→</span>
                    <span className="bg-emerald-50 text-emerald-700 px-1.5 py-0.5 rounded text-[10px]">{e.new_value || '—'}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
          {/* Past Promos section */}
          {groupedPast.length > 0 && (
            <div className="mt-8" ref={pastSectionRef}>
              <div className="flex items-center gap-3 mb-4">
                <div className="flex items-center gap-2 bg-gray-300 text-gray-600 px-3 py-1 rounded-full">
                  <span className="text-[11px] font-mono font-bold tracking-wider">Past Promos</span>
                  <span className="text-[10px] opacity-60">·</span>
                  <span className="text-[10px] font-mono opacity-70">{pastRows.length} promo{pastRows.length !== 1 ? 's' : ''}</span>
                </div>
                <div className="flex-1 h-px bg-border" />
              </div>
              <div className="space-y-6 opacity-60">
                {groupedPast.map(({ date, items }) => (
                  <div key={date}>
                    <div className="flex items-center gap-3 mb-2">
                      <div className="flex items-center gap-2 bg-gray-400 text-white px-3 py-1 rounded-full">
                        <span className="text-[11px] font-mono font-bold tracking-wider">
                          {date ? fmtDate(date) : 'No Date'}
                        </span>
                        <span className="text-[10px] opacity-60">·</span>
                        <span className="text-[10px] font-mono opacity-70">{items.length} promo{items.length > 1 ? 's' : ''}</span>
                      </div>
                      <div className="flex-1 h-px bg-border" />
                    </div>
                    <div className="space-y-2">
                      {items.map(r => (
                        <PromoRow key={r.id} row={r}
                          expanded={expandedId === r.id}
                          onToggle={() => setExpandedId(expandedId === r.id ? null : r.id)}
                          onPatch={patch} updating={updatingId === r.id}
                          isAdmin={isAdmin}
                          allRows={rows}
                          userEmail={user?.email}
                          onClone={cloneAsOnline} />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function CloneOnlineButton({ row: r, onClone }) {
  const [showConfirm, setShowConfirm] = useState(false)
  const [cloning, setCloning] = useState(false)
  const [done, setDone] = useState(false)

  const handleClone = async () => {
    setCloning(true)
    await onClone(r)
    setCloning(false)
    setDone(true)
    setShowConfirm(false)
  }

  if (done) return (
    <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-sm font-body text-blue-700">
      ✓ Online promo created successfully
    </div>
  )

  return (
    <div>
      {!showConfirm ? (
        <button
          onClick={() => setShowConfirm(true)}
          className="flex items-center gap-1.5 text-xs font-body text-blue-600 border border-blue-200 bg-blue-50 hover:bg-blue-100 px-3 py-1.5 rounded-lg transition-colors">
          🌐 Clone as Online Promo
        </button>
      ) : (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 space-y-3">
          <p className="text-sm font-body text-blue-800 font-medium">
            Create an online version of this promo?
          </p>
          <p className="text-xs font-body text-blue-600">
            A new promo will be created with identical details but <span className="font-semibold">Store = Online</span>.
          </p>
          <div className="flex items-center gap-2">
            <button
              onClick={handleClone}
              disabled={cloning}
              className="flex items-center gap-1.5 bg-blue-600 text-white text-xs font-body px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors">
              {cloning ? <Loader2 size={11} className="animate-spin" /> : null}
              {cloning ? 'Creating…' : 'Yes, Create Online Promo'}
            </button>
            <button
              onClick={() => setShowConfirm(false)}
              className="text-xs font-body text-muted hover:text-ink transition-colors">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function InlineCloneButton({ row: r, onClone }) {
  const [cloning, setCloning] = useState(false)
  const [done, setDone] = useState(false)

  const handleClone = async (e) => {
    e.stopPropagation()
    if (!window.confirm(`Create an online version of this promo for ${r.brand_names}?`)) return
    setCloning(true)
    await onClone(r)
    setCloning(false)
    setDone(true)
    setTimeout(() => setDone(false), 3000)
  }

  if (done) return (
    <span className="text-[10px] font-mono text-blue-600 border border-blue-200 bg-blue-50 px-2 py-0.5 rounded-full">
      ✓ Created
    </span>
  )

  return (
    <button
      onClick={handleClone}
      disabled={cloning}
      className="text-[10px] font-mono text-blue-600 border border-blue-200 bg-blue-50 hover:bg-blue-100 px-2 py-0.5 rounded-full transition-colors disabled:opacity-50"
      title="Clone as Online Promo">
      {cloning ? '…' : '+ Online'}
    </button>
  )
}

const SHOPIFY_REQUIRED_COLS = [
  'product_id', 'handle', 'product_title', 'vendor', 'variant_id',
  'status', 'tags', 'sku', 'barcode', 'price', 'compare_at_price'
]

function filterShopifyCols(rows) {
  return rows.map(row => {
    const out = {}
    SHOPIFY_REQUIRED_COLS.forEach(col => { out[col] = row[col] || '' })
    // Fallback: if barcode is empty, use sku; if sku is empty, use variant_id
    if (!out.barcode) out.barcode = out.sku || row['variant_id'] || ''
    if (!out.sku) out.sku = out.barcode || row['variant_id'] || ''
    return out
  })
}

function OnlineBarcodeButton({ row: r, label, sheetId, tabName, barcodeCol, brandCol = 'B', filterCols = false }) {
  const [loading, setLoading] = useState(false)

  const colToIndex = (col) => col.toUpperCase().charCodeAt(0) - 65

  const fetchSheetData = async () => {
    const encodedTab = encodeURIComponent(tabName)
    // Use Apps Script web app for Shopify catalog (preserves all values), gviz/tq for others
    const SHOPIFY_SHEET_ID = '1vKBMLuDD9D50RffQHnwJ5P3SQCOQoFgz5QuVYDLIoHA'
    const url = sheetId === SHOPIFY_SHEET_ID
      ? 'https://script.google.com/macros/s/AKfycbznxvfhNbTIe5oF5f5_iKIL4otb8aMAWixxm9Bnx3-jRU6I4u4YD1egM-wKB5p7FoZwhA/exec'
      : `https://docs.google.com/spreadsheets/d/${sheetId}/gviz/tq?tqx=out:csv&sheet=${encodedTab}&t=${Date.now()}`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Failed to fetch sheet: ${res.status}`)
    const text = await res.text()

    // Full CSV parser that handles quoted multi-line fields
    const parseFullCSV = (csv) => {
      const records = []
      let cur = '', inQ = false, fields = []
      for (let i = 0; i < csv.length; i++) {
        const ch = csv[i]
        const next = csv[i + 1]
        if (ch === '"') {
          if (inQ && next === '"') { cur += '"'; i++ }
          else { inQ = !inQ }
        } else if (ch === ',' && !inQ) {
          fields.push(cur.trim()); cur = ''
        } else if ((ch === '\n' || ch === '\r') && !inQ) {
          if (ch === '\r' && next === '\n') i++
          fields.push(cur.trim()); cur = ''
          if (fields.some(f => f.length > 0)) records.push(fields)
          fields = []
        } else {
          cur += ch
        }
      }
      if (cur || fields.length) { fields.push(cur.trim()); if (fields.some(f => f.length > 0)) records.push(fields) }
      return records
    }

    const records = parseFullCSV(text)
    if (records.length < 2) return { headers: [], rows: [] }
    const headers = records[0]
    const rows = records.slice(1).map(vals => {
      const obj = {}
      headers.forEach((h, i) => { obj[h] = vals[i] || '' })
      return obj
    })
    return { headers, rows }
  }

  const handleClick = async () => {
    setLoading(true)
    try {
      const { headers, rows } = await fetchSheetData()
      const barcodeIdx = colToIndex(barcodeCol)
      const barcodeHeader = headers[barcodeIdx] || barcodeCol

      if (r.sku_file_link) {
        // SKU Level — fetch promo barcodes, filter catalog rows by them
        const promoRes = await fetch(r.sku_file_link)
        const promoText = await promoRes.text()
        const promoLines = promoText.split('\n').map(l => l.trim()).filter(l => l.length > 0)
        if (promoLines.length < 2) { alert('SKU file is empty'); setLoading(false); return }
        const promoHeaders = promoLines[0].split(',').map(h => h.trim())
        const promoBarcodeCol = promoHeaders.find(h => h.toLowerCase().includes('barcode')) || promoHeaders[0]
        const promoRows = promoLines.slice(1).map(line => {
          const vals = line.split(',')
          const obj = {}
          promoHeaders.forEach((h, i) => { obj[h] = (vals[i] || '').trim() })
          return obj
        }).filter(obj => Object.values(obj).some(v => v.length > 0))

        const promoBarcodes = new Set(promoRows.map(row => (row[promoBarcodeCol] || '').toString().trim()).filter(Boolean))
        const filtered = rows.filter(row => promoBarcodes.has((row[barcodeHeader] || '').toString().trim()))

        if (!filtered.length) { alert('No matching barcodes found in catalog'); setLoading(false); return }
        const out1 = filterCols ? filterShopifyCols(filtered) : filtered
        exportCSV(out1, `${r.promo_request_id}_${label.replace(/[^a-zA-Z0-9]/g, '_')}.csv`)
      } else {
        // All SKUs — filter catalog rows by brand
        const barcodeIdx = colToIndex(barcodeCol)
        const brandColIdx = colToIndex(brandCol)
        const brandName = (r.brand_names || '').toLowerCase().trim()
        // Try matching by header name first, fall back to index
        const getBrand = row => {
          const byName = row['vendor'] || row['brand'] || row['Brand Name'] || row['name'] || ''
          if (byName) return byName.toLowerCase().trim()
          return (Object.values(row)[brandColIdx] || '').toLowerCase().trim()
        }
        const filtered = rows.filter(row => {
          const rowBrand = getBrand(row)
          return rowBrand.includes(brandName) || brandName.includes(rowBrand)
        })

        if (!filtered.length) { alert('No barcodes found for this brand in catalog'); setLoading(false); return }
        const out2 = filterCols ? filterShopifyCols(filtered) : filtered
        exportCSV(out2, `${r.promo_request_id}_${label.replace(/[^a-zA-Z0-9]/g, '_')}.csv`)
      }
    } catch (e) {
      console.error(e)
      alert('Failed to fetch catalog: ' + e.message)
    }
    setLoading(false)
  }

  return (
    <button
      onClick={handleClick}
      disabled={loading}
      className="flex items-center gap-1.5 text-xs font-body text-blue-600 border border-blue-200 bg-blue-50 hover:bg-blue-100 px-2.5 py-1.5 rounded-lg transition-colors disabled:opacity-50">
      {loading ? <Loader2 size={11} className="animate-spin" /> : null}
      {loading ? 'Fetching…' : label}
    </button>
  )
}

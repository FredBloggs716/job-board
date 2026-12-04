import { useState, useEffect, useCallback, useRef } from 'react'
import { APPS_SCRIPT_URL, USE_DEMO_DATA } from '../config/api'

// The Apps Script web app cold-starts slowly (often 10-15s) and occasionally
// throws a transient 404/5xx on the first hit before it warms up. A single
// fetch therefore fails "a lot of the time". Retry a few times with backoff and
// a generous per-attempt timeout so one cold start recovers instead of showing
// "can't load data". Returns the ok Response, or throws after exhausting tries.
async function fetchWithRetry(url, options = {}, { attempts = 4, timeoutMs = 30000, backoffMs = 1000 } = {}) {
  let lastError
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(url, { ...options, signal: controller.signal })
      clearTimeout(timer)
      if (res.ok) return res
      lastError = new Error(`the data feed returned ${res.status}`)
    } catch (err) {
      clearTimeout(timer)
      lastError = err?.name === 'AbortError' ? new Error('the data feed timed out') : err
    }
    if (i < attempts - 1) await new Promise(r => setTimeout(r, backoffMs * (i + 1)))
  }
  throw lastError
}

const DEMO_DATA = {
  staff: [
    { name: 'Tom Briggs', role: 'Groundworker' },
    { name: 'James Hollis', role: 'Groundworker' },
    { name: 'Sarah Kent', role: 'Supervisor' },
    { name: 'Mike Shaw', role: 'Plant Operator' },
    { name: 'Dave Cooper', role: 'Drainage' },
    { name: 'Lisa Parr', role: 'Civils' },
    { name: 'Ryan Hall', role: 'Groundworker' },
    { name: 'Emma West', role: 'Admin' },
    { name: 'Chris Ford', role: 'Drainage' },
    { name: 'Nat Simmons', role: 'Plant Operator' },
  ],
  jobs: [
    { ref: 'JOB-001', site: 'Forest Valley Court', type: 'Groundworks', foreman: 'Sarah Kent', active: 'yes' },
    { ref: 'JOB-002', site: 'Mill Lane Industrial', type: 'Drainage', foreman: 'Dave Cooper', active: 'yes' },
    { ref: 'JOB-003', site: 'Brook Street Retail', type: 'Civils', foreman: 'Mike Shaw', active: 'yes' },
  ],
  allocations: [
    { name: 'Tom Briggs', bucket: 'JOB-001' },
    { name: 'James Hollis', bucket: 'JOB-001' },
    { name: 'Sarah Kent', bucket: 'JOB-001' },
    { name: 'Mike Shaw', bucket: 'JOB-002' },
    { name: 'Dave Cooper', bucket: 'JOB-002' },
    { name: 'Lisa Parr', bucket: 'JOB-003' },
    { name: 'Ryan Hall', bucket: 'leave' },
    { name: 'Emma West', bucket: 'other' },
    { name: 'Chris Ford', bucket: 'unassigned' },
    { name: 'Nat Simmons', bucket: 'unassigned' },
  ],
}

// Last successful server response, kept in localStorage so the board can paint
// instantly on the next visit (stale-while-revalidate) and survive a slow or
// failed refresh instead of showing a blank "can't load data" screen.
const CACHE_KEY = 'lgh_live_board_v2'
function readBoardCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    return raw ? JSON.parse(raw) : null
  } catch {
    return null
  }
}
function writeBoardCache(data) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(data))
  } catch {
    // storage full / disabled — caching is best-effort, ignore.
  }
}

async function readLiveBoard() {
  const response = await fetchWithRetry(APPS_SCRIPT_URL, { cache: 'no-store' }, { attempts: 2, timeoutMs: 20000 })
  const data = await response.json()
  if (![data.staff, data.jobs, data.allocations].every(Array.isArray)) {
    throw new Error('The board feed returned unexpected data.')
  }
  return data
}

export function useAllocationData() {
  const [staff, setStaff] = useState([])
  const [jobs, setJobs] = useState([])
  const [allocations, setAllocations] = useState({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [saveState, setSaveState] = useState('idle')
  const reading = useRef(false)
  const saving = useRef(false)

  const applyData = useCallback(data => {
    setStaff(data.staff)
    setJobs(data.jobs.filter(job => job.active?.toLowerCase() === 'yes'))
    setAllocations(Object.fromEntries(data.allocations.map(item => [item.name, item.bucket])))
  }, [])

  const acceptLive = useCallback(data => {
    applyData(data)
    writeBoardCache({ staff: data.staff, jobs: data.jobs, allocations: data.allocations })
    setLoadError(null)
  }, [applyData])

  const load = useCallback(async () => {
    if (reading.current || saving.current) return
    reading.current = true
    try {
      if (USE_DEMO_DATA) { applyData(DEMO_DATA); return }
      const cached = readBoardCache()
      if (cached) { applyData(cached); setLoading(false) }
      acceptLive(await readLiveBoard())
    } catch {
      setLoadError('The live feed did not respond. Any shown plan is the last verified copy. Use Refresh data to retry.')
    } finally {
      reading.current = false
      setLoading(false)
    }
  }, [applyData, acceptLive])

  useEffect(() => {
    void load()
    const refreshVisible = () => { if (!document.hidden) void load() }
    const timer = setInterval(refreshVisible, 60000)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [load])

  const handleMove = useCallback(async (name, bucket) => {
    if (USE_DEMO_DATA) { setAllocations(prev => ({ ...prev, [name]: bucket })); return }
    const password = sessionStorage.getItem('lgh_admin_pw')
    if (!password || reading.current || saving.current) { setSaveState('error'); return }
    saving.current = true
    setSaveState('saving')
    try {
      const current = await readLiveBoard()
      const matches = current.allocations.filter(item => item.name === name)
      const validBucket = ['leave', 'other', 'unassigned'].includes(bucket)
        || current.jobs.some(job => job.ref === bucket && job.active?.toLowerCase() === 'yes')
      if (matches.length > 1 || !current.staff.some(item => item.name === name) || !validBucket) {
        throw new Error('The assignment no longer matches the current board.')
      }
      if (matches[0]?.bucket !== bucket) {
        const updated = current.allocations.filter(item => item.name !== name)
        updated.push({ name, bucket })
        try {
          await fetchWithRetry(APPS_SCRIPT_URL, {
            method: 'POST',
            body: JSON.stringify({ allocations: updated, password }),
          }, { attempts: 1, timeoutMs: 20000 })
        } catch { /* A redirected or timed-out response is resolved by reading the live values. */ }
      }
      const verified = await readLiveBoard()
      acceptLive(verified)
      const results = verified.allocations.filter(item => item.name === name)
      if (results.length !== 1 || results[0].bucket !== bucket) throw new Error('The move was not confirmed.')
      setSaveState('saved')
    } catch {
      setSaveState('error')
    } finally {
      saving.current = false
    }
  }, [acceptLive])

  return { staff, jobs, allocations, loading, loadError, saveState, handleMove, reload: load }
}

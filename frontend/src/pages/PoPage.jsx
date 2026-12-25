import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useParams } from 'react-router'
import { api } from '../api.js'
import { Layout } from '../components/Layout.jsx'
import { Loading, ErrorState } from '../components/States.jsx'
import { PoEditor } from './PoEditor.jsx'
import { PoDetail } from './PoDetail.jsx'
import { useLiveRefresh, DETAIL_REFRESH_MS } from '../live.js'
import { ACTION_LABELS } from '../format.js'

// /pos/new  -> empty editor
// /pos/:id  -> editor if you may edit it (your DRAFT/REJECTED PO),
//              otherwise the read-only detail page (with Approve/Reject if allowed).
export function PoPage() {
  const { id } = useParams()
  const location = useLocation()
  const [po, setPo] = useState(null)
  const [error, setError] = useState(null)
  const [reloads, setReloads] = useState(0)
  const flash = location.state?.flash ?? ''

  useEffect(() => {
    if (!id) return
    let cancelled = false
    api(`/api/pos/${id}`)
      .then((d) => { if (!cancelled) { setPo(d.po); setError(null) } })
      .catch((e) => {
        if (cancelled) return
        setError(e.status === 404
          ? { message: 'This purchase order does not exist, or you do not have access to it.', retry: false }
          : { message: e.message, retry: true })
      })
    return () => { cancelled = true }
  }, [id, reloads])

  const reload = useCallback(() => { setError(null); setPo(null); setReloads((n) => n + 1) }, [])

  // Live updates for the read-only view (someone else approves, rejects or
  // resubmits while it is open). The editor isn't polled: only its owner can
  // change a DRAFT/REJECTED PO, and polling would overwrite what they type.
  const [live, setLive] = useState({ id: null, text: '' }) // notice belongs to one PO
  const liveNotice = live.id === id ? live.text : ''
  const poRef = useRef(po)
  useEffect(() => { poRef.current = po })
  const viewing = !!po && po.id === id && !po.permissions.can_edit
  useLiveRefresh(async () => {
    let fresh
    try {
      fresh = (await api(`/api/pos/${id}`)).po
    } catch (e) {
      if (e.status === 404) setError({ message: 'This purchase order is no longer available to you.', retry: false })
      return
    }
    applyFresh(fresh)
  }, { intervalMs: DETAIL_REFRESH_MS, enabled: viewing })

  // Shows a newer copy of the PO, with a note saying what changed.
  function applyFresh(fresh) {
    const current = poRef.current
    if (!current || current.id !== fresh.id) return
    if (current.updated_at === fresh.updated_at && current.status === fresh.status) return
    const last = fresh.history.at(-1)
    setLive({ id: fresh.id, text: last && last.to_status === fresh.status
      ? `Updated just now: ${ACTION_LABELS[last.action] ?? last.action} by ${last.by.full_name || last.by.username}.`
      : 'This PO was just updated.' })
    setPo(fresh)
  }

  if (!id) return <Layout><BackLink /><PoEditor initialPo={null} /></Layout>
  if (error) return <Layout><BackLink /><ErrorState message={error.message} onRetry={error.retry ? reload : undefined} /></Layout>
  if (!po || po.id !== id) return <Layout><BackLink /><Loading label="Loading purchase order…" /></Layout>

  return (
    <Layout>
      <BackLink />
      {po.permissions.can_edit
        ? <PoEditor key={po.id} initialPo={po} onChanged={setPo} flash={liveNotice || flash} />
        : <PoDetail po={po} onChanged={(p) => { setLive({ id: null, text: '' }); setPo(p) }} onStale={applyFresh} onReload={reload} flash={flash} liveNotice={liveNotice} />}
    </Layout>
  )
}

function BackLink() {
  return <Link to="/">← Back to list</Link>
}

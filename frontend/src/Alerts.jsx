import React, {useEffect, useMemo, useRef, useState} from 'react'
import {alertSource, BUFFER, clearAlternatives, detourKey, groupAlerts, NEAR, weatherNow} from './alerts.js'
import {clock, distance, duration, errors, extraTime, post, tripBody} from './trip.js'
import Icon from './Icon'

const groupIcons = {safety:'shield',street:'street',environment:'light'}
const messages = {invalid_pin:'Choose a point on land in NYC.', duplicate_report:'Someone already reported this issue here.',
  own_report:'You cannot confirm your own report.', session_required:'Allow session cookies and refresh Alerts to respond.',
  feedback_limit:'This report has reached its feedback limit.',
  report_limit:'Too many active reports. Please try later.', report_not_found:'The report expired or is no longer available.'}

function useFeed(url,interval) {
  const [state,setState] = useState({loading:true})
  const [version,setVersion] = useState(0)
  useEffect(()=>{
    let controller, timer
    async function refresh() {
      clearTimeout(timer)
      controller?.abort()
      if (document.hidden) return
      const current = controller = new AbortController()
      setState(old=>({...old,loading:true}))
      try {
        const signal = AbortSignal.any([current.signal,AbortSignal.timeout(15000)])
        const response = await fetch(url,{signal,cache:'no-store'})
        if (!response.ok) throw Error()
        const data = await response.json()
        if (!current.signal.aborted) setState({data,url,checked:Date.now()})
      } catch {
        if (!current.signal.aborted) setState({failed:true})
      } finally {
        if (!current.signal.aborted) timer = setTimeout(refresh,interval)
      }
    }
    refresh()
    document.addEventListener('visibilitychange',refresh)
    return ()=>{controller?.abort();clearTimeout(timer);document.removeEventListener('visibilitychange',refresh)}
  },[url,interval,version])
  const outdated = state.url!==url || Date.now()-state.checked>interval+15000
  return {...state,data:outdated?null:state.data,refresh:()=>setVersion(v=>v+1)}
}

const nyTime = stamp => new Date(stamp).toLocaleString('en-US',{
  timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short',
})

export function Weather({borough}) {
  const feed = useFeed('/api/weather?borough='+encodeURIComponent(borough),120000)
  const [,setTick] = useState(0)
  useEffect(()=>{
    const expiry = Date.parse(feed.data?.expires_at)
    if (!(expiry>Date.now())) return
    const timer = setTimeout(()=>setTick(t=>t+1),expiry-Date.now()+1)
    return ()=>clearTimeout(timer)
  },[feed.data])
  const obs = weatherNow(feed.data,borough)
  const text = obs ? [Math.round(obs.temp_f)+'°F',obs.summary || (obs.wind ? 'Wind '+obs.wind : 'Current temperature')].filter(Boolean).join(' · ')
    : feed.loading?'Checking weather…':'Weather unavailable'
  return <details className="trip-weather">
    <summary>
      <Icon name="weather" size={18}/>
      <span>{text}</span>
      <Icon name="down" size={14}/>
    </summary>
    <div>
      {obs ? <>
        <h3>{obs.area}</h3>
        <p>{[Math.round(obs.temp_f)+'°F / '+Math.round((obs.temp_f-32)*5/9)+'°C',
          obs.wind && 'Wind '+obs.wind,obs.humidity!=null && obs.humidity+'% humidity'].filter(Boolean).join(' · ')}</p>
        <small>{obs.source} · {obs.station}<br/>{nyTime(obs.observed_at)}</small>
      </> : <><p>No recent station reading for {borough}.</p>
        <button className="link" disabled={feed.loading} onClick={feed.refresh}>Check again</button></>}
    </div>
  </details>
}

// Save only withdrawal credentials, never pin coordinates or a route history.
const receiptKey = 'pathwise.receipts'
function receipts() {
  try { return JSON.parse(sessionStorage.getItem(receiptKey)) || {} } catch { return {} }
}

export function useAlerts(route,notify,open) {
  const city = useFeed('/api/incidents',120000)
  const local = useFeed('/api/reports',15000)
  const [tokens,setTokens] = useState(receipts)
  const [pending,setPending] = useState(false)
  const [problem,setProblem] = useState('')
  const [tick,setTick] = useState(0)
  const saving = useRef(false)
  const events = useMemo(()=>[...(local.data?.reports || []),...(city.data?.incidents || [])],[local.data,city.data])
  const groups = useMemo(()=>groupAlerts(route,events,Date.now()),[route,events,tick])
  useEffect(()=>{
    const now = Date.now()
    const deadlines = events.map(e=>Date.parse(e.expires_at)).filter(t=>t>now)
    if (!deadlines.length) return
    const timer = setTimeout(()=>setTick(v=>v+1),Math.min(3600000,Math.min(...deadlines)-now+1))
    return ()=>clearTimeout(timer)
  },[events,tick])
  useEffect(()=>{
    const fresh = Object.fromEntries(Object.entries(tokens).filter(([,r])=>Date.parse(r.expires)>Date.now()))
    if (Object.keys(fresh).length!==Object.keys(tokens).length) setTokens(fresh)
    try { sessionStorage.setItem(receiptKey,JSON.stringify(fresh)) } catch { /* in-memory only */ }
  },[tokens,local.data])
  async function save(body) {
    if (saving.current) return
    saving.current = true
    setPending(true)
    setProblem('')
    try {
      if (body.vote) {
        const result = await post('reports/feedback',body,AbortSignal.timeout(8000))
        notify(result.retired?'Report cleared by the community':'Your feedback was recorded')
      } else if (body.id) {
        await post('reports/withdraw',{id:body.id,token:tokens[body.id].token},AbortSignal.timeout(8000))
        setTokens(old=>{const copy={...old};delete copy[body.id];return copy})
        notify('Report withdrawn')
      } else {
        const {report,token} = await post('reports',body,AbortSignal.timeout(8000))
        setTokens(old=>({...old,[report.id]:{token,expires:report.expires_at}}))
        notify('Report submitted · Expires '+clock(report.expires_at))
        open('alerts')
      }
    } catch(e) {
      setProblem(messages[e.message] || errors[e.message] || 'Could not update the local report. Check Alerts before retrying.')
    } finally {
      local.refresh()
      saving.current=false
      setPending(false)
    }
  }
  return {nearby:groups.nearby,other:groups.other,mapped:groups.mapped,city,local,save,tokens,pending,problem,clear:()=>setProblem('')}
}

export function ReportForm({draft,edit,pick,alerts}) {
  const groups = alerts.local.data?.groups?.filter(g=>groupIcons[g.id])
  if (!groups?.length) return <div className="empty" role="status">
    {alerts.local.loading?'Loading categories…':'Report categories are unavailable.'}
    <button className="link" onClick={alerts.local.refresh} disabled={alerts.local.loading}>Try again</button>
  </div>
  const selected = groups.find(g=>g.id===draft.group)
  function change(next) {
    alerts.clear()
    edit(next)
  }
  return <>
    <h3>What did you see?</h3>
    <div className="report-groups" role="group" aria-label="Report category">
      {groups.map(g=><button key={g.id} className={g.id} aria-pressed={draft.group===g.id}
        onClick={()=>{if (g.id!==draft.group) change({group:g.id,approximate:g.approximate})}}>
        <Icon name={groupIcons[g.id]} size={19}/>{g.label}
        <Icon name={draft.group===g.id?'check':'right'} size={16}/>
      </button>)}
    </div>
    {selected ? <>
      {selected.approximate && <p className="safety-note">Only report when safe. Mark the general area where it happened. Never share your current position or anyone’s identity.</p>}
      <div role="group" aria-label={selected.label}>
        {Object.entries(selected.kinds).map(([kind,label])=><button key={kind} className="choice report-kind"
          aria-pressed={draft.kind===kind} onClick={()=>change({...draft,kind})}>
          {label}{draft.kind===kind && <Icon name="check" size={18}/>}</button>)}
      </div>
      <button className="choice accent" onClick={pick}><Icon name="pin"/>
        <span>{draft.point?'Move pin':'Choose on map'}
          {draft.point && <small>{selected.approximate?'Approximate area selected':draft.point[1].toFixed(5)+', '+draft.point[0].toFixed(5)}</small>}</span>
      </button>
      <p className="help">Others on this local app can see the {selected.approximate?'approximate area':'pin'} and issue for {selected.minutes} minutes. You can withdraw it here.</p>
      {alerts.problem && <p role="alert" className="form-error">{alerts.problem}</p>}
      {(!draft.kind || !draft.point) && <small className="report-hint" role="status">
        {!draft.kind?'Choose the issue you saw.':'Choose a location on the map.'}
      </small>}
      <button className="action" disabled={!draft.kind || !draft.point || alerts.pending} aria-busy={alerts.pending}
        onClick={()=>alerts.save({kind:draft.kind,point:draft.point})}>{alerts.pending?<><i/>Submitting…</>:'Submit report'}</button>
    </> : <p className="help">Choose a category, then mark where you saw the issue.</p>}
    <p className="help"><strong>PathWise does not contact emergency services.</strong></p>
  </>
}

function Feedback({item,alerts}) {
  return <div className="community-feedback">
    <small>{item.confirmations} also saw this · {item.cleared} marked it gone</small>
    {item.mine || alerts.tokens[item.id] ? <small>Your report</small> : <>
      <div role="group" aria-label={'Feedback on '+item.title}>
        {[['seen','I saw this too'],['gone','No longer there']].map(([vote,label])=>
          <button key={vote} aria-pressed={item.my_vote===vote} disabled={alerts.pending || item.my_vote===vote}
            onClick={()=>alerts.save({id:item.id,vote})}>{label}</button>)}
      </div>
      <small>Only respond if you saw the location yourself.</small>
    </>}
  </div>
}

function notifyStatus(feed) {
  const row = feed.data?.sources?.find(s=>s.id==='notify')
  if (!row) return feed.loading?'Checking…':'Unavailable'
  const status = {unavailable:'Unavailable',stale:'Out of date',ok:'Checked'}[row.status]
  return status+(row.checked_at?' · '+clock(row.checked_at):'')
}

export function AlertPanel({alerts,report,scheduled,active,focus,review,detour}) {
  const {nearby,other,city,local,tokens,pending} = alerts
  const chosen = alerts.mapped.find(a=>a.id===focus && !nearby.some(n=>n.id===a.id))
  const mine = other.filter(a=>a.id!==chosen?.id && (a.mine || tokens[a.id]))
  const sorted = [...nearby].sort((a,b)=>Number(b.id===focus)-Number(a.id===focus))
  function event(item) {
    return <article className={'event'+(focus===item.id?' focused':'')} key={item.id}>
      <small>{alertSource(item)}{item.updated_at && ' · '+nyTime(item.updated_at)}</small>
      <h3>{item.title}</h3>
      {item.distance!=null && <b>{item.approximate?'Approximate area near your walk':item.point ? item.distance<10?'On or very close to your walk':'About '+Math.round(item.distance)+' m from your walk':'Area near your walk'}</b>}
      {item.approximate && item.distance==null && <small>Approximate location</small>}
      {item.description && <p>{item.description}</p>}
      {item.source==='community' && <>
        <small>Expires {clock(item.expires_at)}</small>
        <Feedback item={item} alerts={alerts}/>
      </>}
      {item.url && <a className="link" href={item.url} target="_blank" rel="noreferrer">Official notice ↗</a>}
      {tokens[item.id] && <div className="between"><button className="link" disabled={pending} onClick={()=>alerts.save({id:item.id})}>Withdraw</button></div>}
    </article>
  }
  return <>
    <div className="between">
      <button className="link" onClick={report}><Icon name="flag" size={17}/>Report an issue</button>
      <button className="link" disabled={city.loading || local.loading} onClick={()=>{local.refresh();city.refresh()}}>
        {city.loading || local.loading?'Checking…':'Refresh'}</button>
    </div>
    {scheduled && <p className="help">Alerts reflect conditions now, even for a scheduled trip.</p>}
    {alerts.problem && <p role="alert" className="form-error">{alerts.problem}</p>}
    {chosen && event(chosen)}
    <h3 className="section-title">Near your walk · {nearby.length}</h3>
    {detour && <DetourLink detour={detour} review={review}/>}
    {sorted.map(event)}
    {!active ? <p className="help">Choose a route to check nearby alerts.</p> :
      !nearby.length && <p className="help">{local.failed && city.failed?'Alerts are unavailable.':
         'No matching alerts within '+NEAR+' m in the available feeds.'}</p>}
    {mine.length>0 && <><h3>Your other reports</h3>{mine.map(event)}</>}
    <details className="sources">
      <summary>Alert sources{local.failed || city.failed || city.data?.sources?.some(s=>s.id==='notify' && s.status!=='ok')?' · Limited updates':''}</summary>
      <p className="between">Community <span>{local.data?'Checked · '+clock(local.checked):local.loading?'Checking…':'Unavailable'}</span></p>
      <p className="between">Notify NYC <span>{notifyStatus(city)}</span></p>
      <small>Checks while open · Community every 15 sec · Notify NYC every 2 min. Coverage is limited and reports may be delayed.</small>
    </details>
  </>
}

// An alert remains actionable only while its geometry, route and start still match.
// Feed polls with unchanged geometry do not restart the local planner.
export function useDetour({gpsUnavailable,active,routes,ends,departure,subway,progress,alerts}) {
  const blockers = alerts.nearby.filter(a=>a.distance<=BUFFER)
  const id = !gpsUnavailable && blockers.length ? detourKey(blockers) : ''
  const candidate = blockers.find(a=>a.point)
  const [reply,setReply] = useState(null)
  const [retry,setRetry] = useState(0)
  const origin = progress?.origin || ends[0].coordinates
  const eligible = useMemo(()=>id && !progress ? clearAlternatives(routes.filter(r=>r!==active),alerts.mapped) : [],
    [id,progress,routes,active,alerts.mapped])
  const search = Boolean(id && !eligible.length && !subway && candidate)
  const lon = candidate?.point[0], lat = candidate?.point[1]
  useEffect(()=>{
    setReply(null)
    if (!search) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(40000)])
    const key = {active,id,origin}
    const request = {...tripBody([{coordinates:origin},ends[1]],departure),avoid:[lon,lat]}
    post('routes',request,signal).then(({walking,depart_at})=>{
      if (controller.signal.aborted) return
      if (!walking.routes?.length && walking.reason!=='no_detour') throw Error()
      setReply({...key,routes:walking.routes || [],departure:depart_at})
    }).catch(()=>{
      if (!controller.signal.aborted) setReply({...key,error:true})
    })
    return ()=>controller.abort()
  },[search,active,id,origin,ends,departure,lon,lat,retry])
  if (!id) return blockers.length && gpsUnavailable ? {gpsUnavailable:true} : null
  const result = search && reply?.active===active && reply.id===id && reply.origin===origin ? reply : null
  const next = eligible[0] || (result?.routes && clearAlternatives(result.routes,alerts.mapped)[0])
  const base = progress?.route || active
  return {id,item:blockers[0],count:blockers.length,loading:search && !result,error:result?.error,subway,
    retry:()=>setRetry(v=>v+1),next,base,delta:next && next.duration_s-base.duration_s,
    avoided:blockers.map(a=>a.id),origin:progress?.origin,departure:result?.departure || active.legs[0].start}
}

function changeInTime(delta) {
  return !delta ? 'Same time' : extraTime(Math.abs(delta))+(delta>0?' longer':' faster')
}

export function DetourLink({detour,review}) {
  if (detour.gpsUnavailable) return <small className="detour-status">Waiting for a current location to check detours.</small>
  if (detour.loading) return <small className="detour-status">Checking other routes…</small>
  if (detour.error) return <button className="detour-link" onClick={detour.retry}>Couldn’t check alternatives · Try again</button>
  if (!detour.next) return <small className="detour-status">No alternative found away from the alert{detour.count>1?'s':''}.</small>
  return <button className="detour-link" onClick={review}>Review detour · {changeInTime(detour.delta)}<Icon name="right" size={15}/></button>
}

export function DetourPanel({detour,cap,apply,cancel}) {
  const next = detour?.next
  return <>
    {!next ? <p role="status" className="help">This preview is no longer current. Your route hasn’t changed.</p>
      : <>
        <small>{alertSource(detour.item)}</small>
        <h3>{detour.item.title}{detour.count>1?' +'+(detour.count-1):''}</h3>
        <p className="help">{detour.origin?'From your current position. Times compare the remaining walk.':'From your selected start.'}
          {' '}The walking path stays more than {BUFFER} m from mapped alerts.{detour.item.approximate && ' The location is approximate.'}</p>
        <div className="event compare-walk">
          <small>Current · {duration(detour.base.duration_s)}</small>
          <h3>Detour · {duration(next.duration_s)} · {distance(next.walk_m)} walking</h3>
          <b>{changeInTime(detour.delta)}</b>
          {detour.delta>cap*60 && <p>Over your {cap} min extra-time limit.</p>}
        </div>
        <button className="action" onClick={apply}>Switch route</button>
      </>}
    <button className="choice accent" onClick={cancel}>Keep current route</button>
  </>
}

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import Icon from './Icon'
import { Directions, History, Preferences, RouteCard, Search, TimePicker } from './Details'
import {capValue, compareRoutes, priorityLabel, priorityPreset, routeLetter, duration, errors, places, post, timeLabel, tripBody} from './trip'
import {alertSource, BUFFER, sharedPoint, remainingWalk} from './alerts.js'
import {AlertPanel, DetourLink, DetourPanel, ReportForm, useAlerts, useDetour, Weather} from './Alerts.jsx'
import './style.css'
import './alerts.css'

const RouteMap = React.lazy(()=>import('./RouteMap'))
const empty = []
const storageKey = 'pathwise.maxExtraMinutes'
function initialCap() {
  try {
    const saved = capValue(localStorage.getItem(storageKey))
    return [0,5,10,15].includes(saved)?saved:10
  } catch { return 10 }
}

function initialPercent(key, fallback) {
  try {
    const saved = localStorage.getItem('pathwise.'+key)
    if (saved && /^([0-9]{1,2}|100)$/.test(saved)) return Number(saved)
  } catch { /* storage unavailable */ }
  return fallback
}

function Comparison({decision, count, priority, more, unchanged}) {
  const order = decision.order.filter(i=>more || decision.pool.includes(i)).map(routeLetter)
  const first = routeLetter(decision.winner)
  const message = count===1 ? decision.reason
    : decision.pool.length===1 ? 'One option within your time limit'
    : !decision.comparable ? 'Fastest with limited data'
    : priority===0 ? 'Fastest first'
    : !decision.useForecast ? 'Past reports and walking distance'
    : decision.similar ? 'Similar estimates'
    : decision.winner!==decision.fastest ? (priority===100 ? 'Lower report estimate first' : 'Fewer reports for a short detour')
    : !decision.hasImprovement ? 'No clear benefit from a detour'
    : 'Small drop in expected reports'
  return <p role="status" className="comparison-note" aria-atomic="true">
    {order.length>1 && <span className="order-mode" aria-hidden="true">{order.join(' › ')}</span>}
    <span>{unchanged && decision.pool.length>1 && 'Same order · '}{message}</span>
    <span className="sr-order">{priorityLabel(priority)}. {count>1 && <>Recommended route {first}. Order {order.join(', ')}</>}</span>
  </p>
}

function Priority({value, change}) {
  const choices = [[0,'bolt'],[50,'balance'],[100,'shield']]
  return <div className="priority" role="group" aria-label="Route priority">
    {choices.map(([preset,icon])=><button key={preset} aria-pressed={value===preset} onClick={()=>change(preset)}>
      <Icon name={icon} size={15}/>{priorityLabel(preset)}
    </button>)}
  </div>
}

function usePosition(notify) {
  const [location, setLocation] = useState(null)
  const [watching, setWatching] = useState(false)
  const watch = useRef(null)
  const stale = useRef(null)
  function stop() {
    if (watch.current != null) navigator.geolocation.clearWatch(watch.current)
    watch.current = null
    clearTimeout(stale.current)
    setWatching(false)
    setLocation(null)
  }
  function toggle() {
    if (watch.current != null) return stop()
    if (!navigator.geolocation) return notify('Location is unavailable. Use an address or pin.')
    let first = true
    setWatching(true)
    watch.current = navigator.geolocation.watchPosition(({coords})=>{
      if (watch.current == null) return
      const {longitude:x,latitude:y} = coords
      if (x < -74.27 || x > -73.69 || y < 40.48 || y > 40.93) {
        stop()
        return notify('Your position is outside NYC. Choose an address or map pin.')
      }
      setLocation({coords:[x,y],accuracy:coords.accuracy,center:first})
      first = false
      clearTimeout(stale.current)
      stale.current = setTimeout(()=>setLocation(p=>p && {...p,center:false,stale:true}),60000)
    },error=>{
      // A timeout or a lost signal can follow a good reading. Keep listening
      // and mark that fix stale on the existing deadline. Permission loss stops immediately.
      if (watch.current==null || (!first && error.code!==1)) return
      stop()
      notify('Location unavailable. Choose an address or map pin.')
    },
    {timeout:18000,maximumAge:15000,enableHighAccuracy:true})
  }
  useEffect(()=>{
    const hidden = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange',hidden)
    return () => {document.removeEventListener('visibilitychange',hidden);stop()}
  },[])
  return {location,watching,toggle}
}

// Ignore GPS jitter for planning, while keeping the blue location marker current.
function useProgress(route,location) {
  const fix = useMemo(()=>remainingWalk(route,location),[route,location])
  const [anchor,setAnchor] = useState(null)
  useEffect(()=>{
    setAnchor(old=>{
      if (!fix) return null
      if (old?.route===route && Math.abs(old.fix.along-fix.along)<25) return old
      return {route,fix}
    })
  },[route,fix])
  return anchor?.route===route && fix && Math.abs(anchor.fix.along-fix.along)<25 ? anchor.fix : fix
}

function App() {
  const [ends,setEnds] = useState(places.slice(0,2))
  const [depart,setDepart] = useState('')
  const [mode,setMode] = useState('walking')
  const [data,setData] = useState(null)
  const [error,setError] = useState('')
  const [version,setVersion] = useState(0)
  const [manual,setManual] = useState(null)
  const [previousOrder,setPreviousOrder] = useState(null)
  const [priority,setPriority] = useState(()=>priorityPreset(initialPercent('priority',50)))
  const [cap,setCap] = useState(initialCap)
  const [more,setMore] = useState(false)
  const [view,setView] = useState('main')
  const [previous,setPrevious] = useState('main')
  const [editing,setEditing] = useState(0)
  const [sheet,setSheet] = useState('mid')
  const [toast,setToast] = useState('')
  const [locating,setLocating] = useState(false)
  const scroll = useRef(null)
  const timer = useRef(null)
  const requestId = useRef(0)
  const drag = useRef(null)
  const hasDragged = useRef(false)
  const [draft,setDraft] = useState({})
  const [focus,setFocus] = useState(null)
  const [review,setReview] = useState(null)
  const [diversion,setDiversion] = useState(null)
  const tripEnds = diversion?.ends || ends
  const result = diversion?.result || data?.[mode]
  const routes = result?.routes || empty
  const decision = compareRoutes(routes,cap,priority,60,result?.choice_search)
  const unchanged = previousOrder?.routes===routes && previousOrder.cap===cap &&
    previousOrder.priority!==priority && previousOrder.order.every((id,i)=>id===decision.order[i])
  function changePriority(value) {
    setPreviousOrder(manual==null ? {routes,cap,priority,order:decision.order} : null)
    setPriority(value)
    setManual(null)
  }
  const selected = manual ?? decision.winner ?? 0
  const active = routes[selected]
  const subway = mode==='subway'
  const loading = !data && !error
  const hidden = routes.filter(r=>r.extra_s>cap*60).length
  const picking = view==='pick' || view==='reportPin'
  const title = {search:editing?'Choose destination':'Choose start',time:'Departure time',settings:'Route preferences',
    alerts:'Alerts',report:'Report an issue',reportPin:'Pin the issue',detour:'Review detour',
    why:'Why this route?',steps:'Directions',pick:editing?'Pin destination':'Pin start'}[view]

  function notify(text) {
    clearTimeout(timer.current)
    setToast(text)
    timer.current = setTimeout(()=>setToast(''),4200)
  }
  const gps = usePosition(notify)

  const progress = useProgress(!depart && !subway?active:null,gps.location)
  const alerts = useAlerts(progress?.route || active,notify,open)
  // Keep avoided issues on the map and in Alerts. Repeat the banner only if
  // an updated location brings the event back inside the detour threshold.
  const nearby = useMemo(()=>alerts.nearby.filter(a=>a.distance<=BUFFER || !diversion?.avoided.includes(a.id)),
    [alerts.nearby,diversion])
  const gpsUnavailable = gps.watching && !depart && !subway && (!gps.location || gps.location.stale || gps.location.accuracy>45)
  const detour = useDetour({gpsUnavailable,active,routes,ends:tripEnds,departure:depart || null,subway,progress,alerts})
  const reviewing = view==='detour' && detour?.id===review?.id && detour?.next===review?.next ? detour : null
  const preview = useMemo(()=>reviewing?.next?[reviewing.next,active]:null,[reviewing?.next,active])
  const displayedEnds = useMemo(()=>reviewing?.origin && preview
    ? [{label:'Current position',coordinates:reviewing.origin},tripEnds[1]] : tripEnds,[reviewing?.origin,preview,tripEnds])
  const lastAlerts = useRef(null)
  useEffect(()=>{
    const last = lastAlerts.current
    const added = last && last.route===active && nearby.find(a=>!last.ids.has(a.id))
    if (added && !alerts.tokens[added.id] && ['main','steps'].includes(view)) {
      notify(alertSource(added)+' · '+added.title+' near your walk')
    }
    lastAlerts.current = {route:active,ids:new Set(nearby.map(a=>a.id))}
  },[nearby,active])
  function open(page,itemId=null) {
    if (page!=='detour') setReview(null)
    setFocus(page==='alerts'?itemId:null)
    alerts.clear()
    requestId.current++
    setLocating(false)
    setPrevious(view)
    setView(page)
    setSheet(['main','detour'].includes(page)?'mid':['pick','reportPin'].includes(page)?'mini':'full')
  }
  function back() {
    if ((view==='why' || view==='alerts') && previous==='steps') open('steps')
    else if (view==='reportPin') open('report')
    else if (view==='detour' || (view==='report' && previous==='alerts')) open('alerts')
    else if (view==='pick') open('search')
    else open('main')
  }
  function newReport() {
    setDraft({})
    open('report')
  }
  function reviewDetour() {
    setReview({id:detour.id,next:detour.next})
    open('detour')
  }
  function applyDetour() {
    if (!reviewing?.next) return
    const {next,departure} = reviewing
    setDiversion({result:{routes:[{...next,extra_s:0}]},departure,ends:displayedEnds,avoided:reviewing.avoided,
      manual:diversion?diversion.manual:manual,more:diversion?diversion.more:more})
    setManual(0)
    setMore(false)
    open('main')
  }
  function undo() {
    const original = data[mode].routes[diversion.manual]
    setManual(original && (original.extra_s<=cap*60 || diversion.more) ? diversion.manual : null)
    setMore(diversion.more)
    setDiversion(null)
    open('main')
  }
  function retry() {
    setDiversion(null)
    setManual(null);setMore(false);setError('');setData(null);setVersion(v=>v+1)
  }
  function choose(p) {
    setEnds(tripEnds.map((end,i)=>i===editing?p:end))
    open('main');retry()
  }
  function useGPS() {
    if (!navigator.geolocation) return notify('Location is unavailable. Use a map pin.')
    const id = ++requestId.current
    setLocating(true)
    navigator.geolocation.getCurrentPosition(({coords})=>{
      if (id!==requestId.current) return
      choose({label:'My location',coordinates:[coords.longitude,coords.latitude]})
    },()=>{
      if (id!==requestId.current) return
      setLocating(false);notify('Could not get your location. Select a place or map pin.')
    },{timeout:12000, maximumAge:15000})
  }
  function changeMode(next) {
    if (mode===next) return
    setDiversion(null);setManual(null);setMode(next);setMore(false)
  }
  function select(index) {
    if (!routes[index]) return
    if (routes[index].extra_s>cap*60) setMore(true)
    setManual(index)
    if (view!=='main') open('main')
    if (sheet==='mini') setSheet('mid')
  }

  useEffect(()=>{
    const controller = new AbortController()
    post('routes',{...tripBody(ends,depart),alternatives:true},AbortSignal.any([controller.signal,AbortSignal.timeout(32000)]))
      .then(res=>{if (!controller.signal.aborted) setData(res)})
      .catch(e=>{if(!controller.signal.aborted) setError(errors[e.message]?e.message:'offline')})
    return ()=>controller.abort()
  },[ends,depart,version])

  useEffect(()=>{
    try {
      localStorage.setItem(storageKey,String(cap))
      localStorage.setItem('pathwise.priority',String(priority))
    } catch { /* Private browsing can block storage. */ }
  },[cap,priority])
  useEffect(()=>{
    if (scroll.current) scroll.current.scrollTop = 0
    const key = e=>{if (e.key==='Escape' && view!=='main') back()}
    window.addEventListener('keydown',key)
    return ()=>window.removeEventListener('keydown',key)
  },[view,previous,mode])

  function dragEnd(event) {
    if (drag.current == null) return
    const dy = event.clientY-drag.current
    drag.current=null
    if (Math.abs(dy)<22) return
    hasDragged.current=true
    setSheet(dy<0 ? sheet==='mini'?'mid':'full' : sheet==='full'?'mid':'mini')
  }
  function toggleSheet(e) {
    if (hasDragged.current && e.detail!==0) {hasDragged.current=false;return}
    setSheet(sheet==='full'?'mid':'full')
  }
  const notices = <>
    {diversion && <div className="between diversion"><strong>Detour active</strong>
      <button className="link" onClick={undo}>Undo detour</button></div>}
    {nearby.length>0 && <div className="alert-callout" role="status">
      <button className="nearby" onClick={()=>open('alerts')}>
        <Icon name="bell" size={18}/><span>
          <b>{nearby[0].title}{nearby.length>1?' +'+(nearby.length-1):''}</b>
          <small>{alertSource(nearby[0])} · {progress?'Near your remaining walk':'Near your walk now'}</small>
        </span><Icon name="right" size={18}/>
      </button>
      {detour && <DetourLink detour={detour} review={reviewDetour}/>}
    </div>}
  </>
  function pickPoint(coordinates) {
    if (view==='reportPin') {
      setDraft({...draft,point:sharedPoint(coordinates,draft.approximate)})
      open('report')
    } else {
      choose({label:'Map pin · '+coordinates[1].toFixed(4)+', '+coordinates[0].toFixed(4),coordinates})
    }
  }
  const pane = <>
    <header className="between head">
      <h1><img width="35" height="35" src="/pathwise.svg" alt=""/>PathWise</h1>
      <div className="quick-actions">
        <button onClick={()=>open('alerts')}><Icon name="bell" size={16}/>Alerts
          {nearby.length>0 && <i/>}</button>
        <button onClick={newReport} aria-label="Report an issue" title="Report an issue"><Icon name="flag" size={16}/><span>Report</span></button>
        <button className="round" aria-label="Route preferences" onClick={()=>open('settings')}><Icon name="gear"/></button>
      </div>
    </header>
    {notices}
    <div className="fields">
      <span className="stops"><i/><b/><Icon name="pin" size={20}/></span>
      <div className="endpoints">{tripEnds.map((point,i)=><button key={i}
        aria-label={(i?'Destination, ':'Start, ')+point.label} title={point.label}
        onClick={()=>{setEditing(i);open('search')}}><span>{point.label}</span></button>)}</div>
      <button className="round swap" aria-label="Swap start and destination" onClick={()=>{
        setEnds([tripEnds[1],tripEnds[0]]);retry()
      }}><Icon name="swap" size={17}/></button>
    </div>
    <div className="between time-row">
      <button className="link" onClick={()=>open('time')}><Icon name="clock" size={16}/>{timeLabel(depart)}<Icon name="down" size={14}/></button>
      <button className="link" onClick={()=>open('settings')}>Preferences<Icon name="right" size={14}/></button>
    </div>
    {data?.boroughs?.[0] && <Weather borough={data.boroughs[0]}/>}
    <div className="mode" role="group" aria-label="Travel mode">
      {['walking','subway'].map(m=><button key={m} onClick={()=>changeMode(m)} aria-pressed={mode===m}>
        <Icon name={m==='walking'?'walk':'train'}/>{m==='walking'?'Walking':'Subway'}
      </button>)}
    </div>
    <Priority value={priority} change={changePriority}/>
    <div className="between route-head"><h2>{subway?'Subway':'Walking'} route{routes.length>1?'s':''}</h2>
    </div>
    {active && !diversion && <Comparison decision={decision} unchanged={unchanged && manual==null} more={more} count={routes.length} priority={priority}/>}
    <div aria-live="polite">
      {loading && <div className="loading"><i/>Finding routes…</div>}
      {!loading && !active && <div className="empty">
        <p>{errors[error || result?.reason] || 'No route available. Try another time or place.'}</p>
        {subway && data?.walking.routes.length>0 && <button className="link" onClick={()=>changeMode('walking')}>Show walking route<Icon name="right" size={15}/></button>}
        {(error?.includes('time') || result?.reason==='outside_schedule') &&
          <button className="link" onClick={()=>open('time')}>Change time</button>}
        <button className="link" onClick={retry}>Try again</button>
      </div>}
      {decision.order.map(i=>(more || routes[i].extra_s<=cap*60) &&
        <RouteCard key={i} route={routes[i]} active={selected===i} overLimit={routes[i].extra_s>cap*60}
          number={i+1} code={routes.length>1 ? routeLetter(i) : null} reportNote={decision.labels?.[i]} suggested={manual!=null && manual!==decision.winner && i===decision.winner}
          selected={()=>select(i)} details={()=>open('why')}/>)}
    </div>
    {hidden>0 && <button className="link reveal" onClick={()=>{
      if (more && active.extra_s>cap*60) setManual(null)
      setMore(!more)
    }}>{more?'Hide slower routes':'Show '+hidden+' beyond your time limit'} <Icon name={more?'up':'down'} size={15}/></button>}
    {active && <button className="action" onClick={()=>open('steps')}><Icon name="go"/>View directions</button>}
    {active && <p className="fine">{subway?'MTA schedule · No live delays':'Walking times are estimates'}</p>}
  </>

  return <main data-sheet={sheet} data-issues={nearby.length>0 || view==='report' && !!draft.point} className={picking?'choosing-pin':''}>
    <React.Suspense fallback={null}><RouteMap ends={displayedEnds} routes={preview || routes}
      selected={preview?0:selected} preview={!!preview} picking={picking} sheet={sheet} subway={subway}
      alerts={alerts.mapped} nearby={alerts.nearby} showAlerts={id=>open('alerts',id)} draft={view==='report'?draft.point:null}
      location={gps.location} watching={gps.watching} onLocate={gps.toggle} notify={notify}
      onPick={pickPoint} onPlace={view==='pick'?choose:null}
      onSelect={i=>{if (!['report','detour','alerts'].includes(view)) select(i)}}/></React.Suspense>
    {gps.watching && <button className="sharing glass" onClick={gps.toggle}>
      {gps.location?.stale?'Last known position':gps.location?'Location on':'Finding location…'} · Stop</button>}
    <section className="panel glass" aria-label="Plan a trip">
      {!picking && <button className="handle" aria-label="Expand or collapse route sheet" aria-expanded={sheet==='full'}
        onPointerDown={e=>{hasDragged.current=false;drag.current=e.clientY;e.currentTarget.setPointerCapture(e.pointerId)}}
        onPointerUp={dragEnd} onPointerCancel={()=>{drag.current=null}} onClick={toggleSheet}><i/></button>}
      {!picking && sheet==='mini' && <button className="mini-label" onClick={()=>setSheet('mid')}>
        <Icon name={nearby.length?'bell':subway?'train':'walk'}/>{nearby.length?nearby.length+' nearby · ':''}{active?duration(active.duration_s)+' · ':''}{tripEnds[1].label}<Icon name="up"/></button>}
      <div className="scroll" ref={scroll}>
        {view==='main' ? pane : <>
          <header className="subhead"><button className="round" aria-label="Back" onClick={back}><Icon name="back"/></button>
            <h2>{title}</h2></header>
          {view==='alerts' && <AlertPanel alerts={alerts} active={active} focus={focus}
            report={newReport} detour={detour} review={reviewDetour} scheduled={!!depart}/>}
          {view==='report' && <ReportForm draft={draft} edit={setDraft} pick={()=>open('reportPin')} alerts={alerts}/>}
          {view==='reportPin' && <p className="help">{draft.approximate?'Choose the general area of the incident. The pin will be rounded.':'Tap the map where you saw the issue.'}</p>}
          {view==='detour' && <DetourPanel detour={reviewing} cap={cap} apply={applyDetour} cancel={()=>open('main')}/>}
          {view==='search' && <Search index={editing} choose={choose} other={tripEnds[1-editing]} pick={()=>open('pick')} useGPS={useGPS}/>}
          {view==='pick' && <p className="help">Tap a place name or any point to set your {editing?'destination':'start'}.</p>}
          {view==='time' && <TimePicker value={depart} ambiguous={error==='ambiguous_local_time'} save={time=>{
            setEnds(tripEnds);setDepart(time);open('main');retry()
          }}/>}
          {view==='settings' && <Preferences cap={cap}
            setCap={n=>{setCap(n);setMore(false);setManual(null)}}
            reset={()=>{setPriority(50);setCap(10);setMore(false);setManual(null)}}
            back={back}/>}
          {view==='why' && active && <History route={active} subway={subway}
            selected={selected} decision={decision} priority={priority} cap={cap} detour={!!diversion}/>}
          {view==='steps' && active && <>{notices}
            <div className="between trip-actions"><button className="link" onClick={()=>open('alerts')}><Icon name="bell" size={16}/>Alerts</button>
              <button className="link" onClick={newReport}><Icon name="flag" size={16}/>Report</button>
            </div>
            <Directions route={active} ends={tripEnds} departure={diversion?.departure || data.depart_at} showHistory={()=>open('why')}/></>}
        </>}
      </div>
    </section>
    {(toast || locating) && <div className="toast" role="status">{toast || 'Finding your location…'}</div>}
  </main>
}

createRoot(document.getElementById('root')).render(<App/>)

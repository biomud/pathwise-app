import React, { useEffect, useMemo, useState } from 'react'
import Icon from './Icon'
import {findPlaces, indexPlaces, landmarkData} from './landmarks'
import { extraTime, forecastLabel, prediction, forecastReason, quarterLabel, arrival, clock, distance, duration, errors, legTitle, localNow, places, post, trains } from './trip'

export function Search({index,choose,pick,useGPS,other}) {
  const [query,setQuery] = useState('')
  const [reply,setReply] = useState(null)
  const [catalog,setCatalog] = useState(null)
  const term = query.trim()
  useEffect(()=>{
    let active=true
    landmarkData().then(data=>{if (active) setCatalog(data)})
      .catch(()=>{if (active) setCatalog(false)})
    return ()=>{active=false}
  },[])
  const indexData = useMemo(()=>indexPlaces(catalog,places),[catalog])
  const status = term.length<3 ? '' : reply?.term===term ? reply.status : 'loading'
  const options = useMemo(()=>findPlaces(indexData,term,other,reply?.term===term?reply.places:[]),
    [indexData,term,other,reply])
  useEffect(()=>{
    if (term.length < 3) return
    const controller = new AbortController()
    const timer=setTimeout(async ()=>{
      try {
        const data=await post('search',{text:term},AbortSignal.any([controller.signal,AbortSignal.timeout(11000)]))
        if (!controller.signal.aborted) setReply({term,places:data.places,status:'ready'})
      } catch {
        if (!controller.signal.aborted) setReply({term,places:[],status:'error'})
      }
    },350)
    return ()=>{clearTimeout(timer);controller.abort()}
  },[term])
  return <>
    <div className="search-box"><Icon name="search"/>
      <input autoFocus maxLength="140" aria-label="Search NYC" type="search" placeholder="Building, landmark or address"
        value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{
          if (e.key==='Enter' && options.length && !e.nativeEvent.isComposing) choose(options[0])
        }}/>
    </div>
    <small className="help">Search text goes to NYC Planning. Map pins stay local.</small>
    {index===0 && <button className="choice accent" onClick={useGPS}><Icon name="locate"/>Use my location</button>}
    <button className="choice accent" onClick={pick}><Icon name="map"/>Choose on map</button>
    <h3 className="section-title">{term ? 'Results' : 'NYC landmarks'}</h3>
    <div aria-live="polite">
      {options.map((p,i)=><button key={p.label + i} className="choice" onClick={()=>choose(p)}>
        <Icon name={p.kind?'landmark':'pin'}/><span>{p.label}<small>{p.detail || p.borough}</small></span></button>)}
      {(!options.length && (status==='loading' || catalog===null)) && <p className="help">Searching NYC…</p>}
      {status==='error' && <p className="help">{options.length?'Address lookup unavailable. Showing local places.':errors.search_unavailable}</p>}
      {catalog===false && <p className="help">The city landmark list is unavailable. Try a street address.</p>}
      {!options.length && catalog!==null && status==='ready' && <p className="help">No places found. Try the street address or choose a map pin.</p>}
      {!options.length && term.length<3 && <p className="help">Type at least three characters.</p>}
    </div>
  </>
}

export function TimePicker({value,save,ambiguous}) {
  const [time,setTime] = useState(value.slice(0,16) || localNow())
  return <form onSubmit={e=>{e.preventDefault();save(time)}}>
    <p className="help">All times are local to New York. Subway trips follow the published MTA schedule.</p>
    <button type="button" className="choice accent" onClick={()=>save('')}><Icon name="clock"/>Leave now</button>
    <label className="section-title" htmlFor="depart">Depart at</label>
    <input id="depart" className="date" type="datetime-local" value={time} required onChange={e=>setTime(e.target.value)}/>
    {ambiguous && time===value.slice(0,16) ? <>
      <p className="help">{errors.ambiguous_local_time}</p>
      <button type="button" className="choice accent" onClick={()=>save(time+'-04:00')}>First occurrence (EDT)</button>
      <button type="button" className="choice accent" onClick={()=>save(time+'-05:00')}>Second occurrence (EST)</button>
    </> : <button className="action" type="submit">Apply departure</button>}
  </form>
}

export function Preferences({cap,setCap,reset,back}) {
  return <>
    <h3>How much extra time is OK?</h3>
    <p className="help">Compared with the fastest trip in your travel mode.</p>
    <div className="time-choices" role="group" aria-label="Maximum extra time">
      {[0,5,10,15].map(n=><button key={n} aria-pressed={cap===n} onClick={()=>setCap(n)}>
        {n?'+'+n+' min':'None'}
      </button>)}
    </div>
    <p className="help">{cap ? 'For a 20 min trip, you’ll see routes up to '+(20+cap)+' min.' : 'Only the fastest trips will be suggested.'}</p>
    <button className="action" onClick={back}>Done</button>
    <button className="link reset-trip" onClick={reset}>Reset preferences</button>
  </>
}

// Preserve the shape and north-up orientation of the actual walk, even for tied ETAs.
const WalkTrace = React.memo(function WalkTrace({route}) {
  const coordinates = route.legs.flatMap(leg=>leg.geometry?.coordinates || [])
  if (coordinates.length<2) return <Icon name="walk"/>
  const [lon,lat] = coordinates[0]
  const east = Math.cos(lat*Math.PI/180)
  const xy = coordinates.map(([x,y])=>[(x-lon)*east,lat-y])
  const xs = xy.map(p=>p[0]), ys = xy.map(p=>p[1])
  const width = Math.max(...xs)-Math.min(...xs), height = Math.max(...ys)-Math.min(...ys)
  const zoom = 1/(Math.max(width/44,height/28)||1)
  const x0 = Math.min(...xs)+width/2, y0 = Math.min(...ys)+height/2
  const points = xy.map(([x,y])=>[26+(x-x0)*zoom,18+(y-y0)*zoom].map(n=>n.toFixed(1)))
  return <svg className="walk-trace" aria-hidden="true" viewBox="0 0 52 36" width="52" height="36">
    <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round"/>
    <circle cx={points[0][0]} cy={points[0][1]} r="2.7" fill="white" stroke="currentColor" strokeWidth="1.8"/>
    <circle cx={points.at(-1)[0]} cy={points.at(-1)[1]} r="3" fill="currentColor"/>
  </svg>
})

export function RouteCard({route,active,selected,details,number,code,overLimit,suggested,reportNote}) {
  const rides = trains(route)
  const line = rides.map(r=>r.line).join(' → ')
  const time = duration(route.duration_s)
  const length = distance(route.walk_m)+(rides.length?' walking':'')
  const note = overLimit?'Over limit':suggested?'Suggested':''
  return <article className={'card'+(active?' selected':'')}>
    <button aria-pressed={active} className="choose-route" onClick={selected}
      aria-label={[line?'Subway route '+number+' · '+line:'Walking route '+number,code,time,length,note,reportNote].filter(Boolean).join(', ')}>
      {code && <span className="route-letter">{code}</span>}
      {line ? <span className="train-lines">{line}</span> : <WalkTrace route={route}/>}
      <span className="card-inner">
        <strong>{time}</strong>
        <small>{length}{note && ' · '+note}</small>
        {reportNote && <span className="report-tag">{reportNote}</span>}
      </span>
      {active ? <span className="check"><Icon name="check" size={16}/></span> : <span className="radio"/>}
    </button>
    {active && <div className="card-context">
      <button className="link why" onClick={details}>Why this route?<Icon name="right" size={14}/></button>
    </div>}
  </article>
}

export function History({route,subway,selected,decision,priority,cap,detour}) {
  const over = route.extra_s>cap*60
  const forecast = prediction(route)
  const strategy = priority===0 ? 'Faster chooses the quickest trip.'
    : priority===50 ? 'Balanced favors a shorter trip when the estimated reduction is small for the extra time.'
    : 'Safety Priority considers smaller, consistent drops in expected reports within your time limit.'
  return <>
    {detour && <p className="help">You switched to a route around an alert. Undo the detour to see the original options.</p>}
    {!detour && <><h3>{route.extra_s ? extraTime(route.extra_s)+' longer than the fastest option' : 'Fastest available by travel time'}</h3>
    <p className="help">{over ? 'Your selection exceeds the '+cap+' min limit and cannot be recommended.'
      : selected!==decision.winner ? 'You picked this route manually.' : decision.reason}
      {subway && ' Times include walking, waiting and transfers.'}</p></>}
    {!over && !detour && decision.detail?.[selected] && selected!==decision.winner &&
      <p className="help">{decision.detail[selected]}</p>}
    {!detour && decision.comparable && !decision.useForecast && <p className="help">Some forecasts are unavailable. We use past reports and walking distance for all options.</p>}
    <section className="report-level projection">
      <h3>Along your walk</h3>
      {forecast ? <>
        <p>{forecast.sections?.some(s=>s.highlight)
          ? 'Amber marks stretches where we expect more reports than along the rest of this walk.'
          : 'No stretches stood out in the available estimates.'}</p>
        <p>Estimates reflect past NYPD reports. They can’t predict personal harm. See Alerts for current issues.</p>
        <details><summary>Data &amp; NYC comparison</summary>
          {!detour && decision.useForecast && decision.comparable && <p>{strategy} We compare routes for this trip and treat small differences as ties.</p>}
          <p>Citywide report activity · {forecastLabel(route)}. This compares the walk with streets across NYC at a similar time. Busier streets can have more reports.</p>
          <p>We estimate the average number of reports within 100 m of points along your walk. Longer stretches count more. We check the result at two sampling distances.</p>
          <p>{quarterLabel(forecast)} estimate · NYPD data through {forecast.data_through}.</p>
        </details>
      </> : <p>{forecastReason(route)}</p>}
    </section>
    {subway && <p className="help">Only the walks to and from the subway are assessed.</p>}
  </>
}

export function Directions({route,ends,departure,showHistory}) {
  const subway = trains(route).length > 0
  return <>
    <h2>{duration(route.duration_s)} · {distance(route.walk_m)} walking</h2>
    <p className="help">{clock(departure)} – {arrival(route,departure)}</p>
    {subway && <div className="schedule">Scheduled · MTA subway<br/>{duration(route.walk_s)} walking · {route.wait_s ? route.wait_s < 60 ? 'Under 1 min' : duration(route.wait_s) : '0 min'} waiting · {route.transfers} {route.transfers===1?'transfer':'transfers'}</div>}
    <p className="help">Map markers show the first and last points on the route. These may differ from your pin or building entrance.</p>
    <div className="itinerary">
      <div className="stop"><i/>{ends[0].label}</div>
      {route.legs.map((leg,i) => <section key={i} className="segment">
        <div className="segment-title"><Icon name={leg.role==='ride'?'train':'walk'}/>
          <div><h3>{legTitle(leg,ends[1].label)}</h3>
            <small>{clock(leg.start)} – {clock(leg.end)} · {duration(leg.duration_s)}{leg.role!=='ride' && ' · '+distance(leg.distance_m)}</small>
          </div></div>
        {leg.role==='ride' ? <>
          <p>Toward {leg.direction || leg.to} · Board at {leg.from}</p>
          <details><summary>{Math.max(0,leg.stops.length-1)} {leg.stops.length===2?'stop':'stops'}</summary>
            <ol>{leg.stops.map((s,k)=><li key={k}>{s}</li>)}</ol>
          </details>
        </> : <ol className="steps">
          {leg.steps.map((step,k)=><li key={k}><span>{step.instruction}</span><small>{distance(step.distance_m)}</small></li>)}
        </ol>}
      </section>)}
      <div className="stop end"><Icon name="pin"/>{ends[1].label}</div>
    </div>
    <button onClick={showHistory} className="link"><Icon name="info" size={16}/>Why this route?</button>
  </>
}

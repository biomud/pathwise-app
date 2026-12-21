export const places = [
  { label: 'Bobst Library', detail: '70 Washington Square South', coordinates: [-73.9973, 40.7295] },
  { label: 'Union Square Park', detail: 'Manhattan', coordinates: [-73.9903, 40.7359] },
  { label: 'Grand Central', detail: 'East 42nd Street, Manhattan', coordinates: [-73.9772, 40.7527] },
  { label: 'Pier 40', detail: 'Hudson River Park, Manhattan', coordinates: [-74.0108, 40.7281] },
]

export const errors = {
  walking_preferred_for_short_trip: 'This trip is short enough that the planner suggests walking. Try a longer trip for subway options.',
  outside_schedule: 'This date is outside the local MTA schedule. Choose another date or use Walking.',
  no_route: 'No connection found. Try another departure time or move a pin to a nearby street.',
  endpoint_unreachable: 'The route cannot reach one of these points. Move the pin closer to a street.',
  planner_unavailable: 'The local route planner is unavailable. Please try again.',
  schedule_unavailable: 'The subway schedule is unavailable. Check the Walking tab.',
  incomplete_itinerary: 'We could not verify this route. Try a nearby intersection.',
  use_nyc_longitude_latitude: 'Choose two places on land in New York City. If you selected a pier, try a nearby street.',
  choose_distinct_endpoints: 'Choose a different destination from your starting point.',
  ambiguous_local_time: 'That time happens twice in New York. Select the first or second occurrence.',
  nonexistent_local_time: 'Clocks skip this time in New York. Pick another departure time.',
  invalid_departure: 'Enter a valid date and departure time.',
  boundary_unavailable: 'City boundaries are temporarily unavailable. Try again.',
  try_again: 'The planner is busy. Try again in a moment.',
  search_unavailable: 'Address search is unavailable. You can still choose a point on the map.',
  offline: 'Cannot reach the local route service. Check the connection and try again.',
}

// A cancelled browser request may still occupy a local planner slot.
export async function post(path, body, signal, retryBusy = true) {
  signal?.throwIfAborted()
  const res = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  })
  const result = await res.json().catch(() => ({}))
  signal?.throwIfAborted()
  if (retryBusy && path === 'routes' && res.status === 503 && result.error === 'try_again') {
    await new Promise(resolve => setTimeout(resolve, 850))
    return post(path, body, signal, false)
  }
  if (!res.ok) throw Error(result.error || 'offline')
  if (path === 'routes' && (!result.walking || !result.subway)) throw Error('offline')
  return result
}

const ny = {timeZone: 'America/New_York'}
export const clock = iso => new Date(iso).toLocaleTimeString('en-US', {...ny, hour:'numeric', minute:'2-digit'})
export function timeLabel(local) {
  if (!local) return 'Leave now'
  return new Date(local.slice(0,16) + 'Z').toLocaleString('en-US', {
    month:'short', day:'numeric', hour:'numeric', minute:'2-digit', timeZone:'UTC',
  })
}
export function localNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    ...ny, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
  }).formatToParts(new Date())
  const f = Object.fromEntries(parts.map(x => [x.type, x.value]))
  return f.year + '-' + f.month + '-' + f.day + 'T' + f.hour + ':' + f.minute
}
export const duration = seconds => {
  const m = Math.max(1, Math.round(seconds / 60))
  return m < 60 ? m + ' min' : Math.floor(m / 60) + ' hr' + (m % 60 ? ' ' + (m % 60) + ' min' : '')
}
export function extraTime(seconds) {
  const mins = Math.floor(seconds / 60)
  const rest = seconds % 60
  return mins && rest ? mins+'m '+rest+'s' : mins ? mins+' min' : rest+'s'
}

export const distance = meters => meters < 161
  ? Math.round(meters * 3.28084) + ' ft' : (meters / 1609.344).toFixed(1) + ' mi'
export const trains = route => route.legs.filter(leg => leg.role === 'ride')
export function arrival(route, depart) {
  return clock(route.arrival) + (depart.slice(0,10) === route.arrival.slice(0,10) ? '' : ' (+1 day)')
}
export function legTitle(leg, target) {
  if (leg.role === 'ride') return 'Take the ' + leg.line + ' to ' + leg.to
  if (leg.role === 'access') return 'Walk to ' + leg.to
  if (leg.role === 'transfer') return 'Transfer to ' + leg.to
  return 'Walk to ' + target
}
export function tripBody(endpoints, departure) {
  const [origin, destination] = endpoints.map(p => p.coordinates)
  return departure ? { origin, destination, depart_at: departure } : { origin, destination }
}
export function capValue(raw) {
  const n = Number(raw)
  return raw != null && Number.isInteger(n) && n >= 0 && n <= 30 ? n : 10
}

export function activityLabel(route) {
  const data = route?.report_activity
  if (data?.status !== 'available' || data.basis !== 'observed_reports') return 'Insufficient data'
  return ({lower:'Lower',typical:'Typical',higher:'Higher'})[data.level] || 'Insufficient data'
}

// Snap previously stored continuous preferences to the nearest preset.
export function priorityPreset(value) {
  if (!Number.isFinite(value) || value<0 || value>100) return 50
  return value<25 ? 0 : value>75 ? 100 : 50
}

export function priorityLabel(value) {
  return ({0:'Faster',50:'Balanced',100:'Safety Priority'})[priorityPreset(value)]
}

export function prediction(route) {
  const f = route?.forecast
  if (f?.status!=='available' || f.basis!=='predicted_reports' || f.model!=='activity-v4'
      || !['lower','typical','higher'].includes(f.level) || !f.data_through
      || !Number.isFinite(f.rank) || f.rank<0 || f.rank>1
      || !Number.isFinite(f.estimate) || f.estimate<0 || !(f.coverage>=.85 && f.coverage<=1)
      || !f.period_start || !f.period_end || f.data_through>=f.period_start) return null
  return f
}

const monthNames = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
export function quarterLabel(f) {
  // These are New York calendar dates. Avoid shifting the first day into the previous month.
  const month = date=>monthNames[Number(date.slice(5,7))-1]
  return month(f.period_start)+'–'+month(f.period_end)+' '+f.period_start.slice(0,4)
}

export function forecastLabel(route) {
  return ({lower:'Lower',typical:'Typical',higher:'Higher'})[prediction(route)?.level] || 'Unavailable'
}

export function forecastReason(route) {
  return ({
    area_validation:'The forecast has not passed local checks for this area.',
    outside_window:'Forecasts cover Oct–Dec 2026 and Jan–Mar 2027. All outdoor walking must fall within one of these periods.',
    walking_coverage:'Too little of this walk has enough evidence for a forecast.',
    unstable_band:'The evidence varies too much to give this walk a reliable estimate.',
  })[route.forecast?.reason] || 'The forecast is unavailable. You can still use directions.'
}

export function match(route, reports, useForecast=false) {
  const a = useForecast ? prediction(route) : route.report_activity
  if (!a || (!useForecast && activityLabel(route)==='Insufficient data') || !(a.coverage>=.85 && a.coverage<=1)
      || !Number.isFinite(a.lower_activity_credit) || a.lower_activity_credit<0
      || a.lower_activity_credit>a.coverage+.001 || !Number.isFinite(a.outdoor_m)
      || a.outdoor_m<=0 || !a.period_start || !a.period_end) return null
  const activity = reports * a.lower_activity_credit
  const walk = (100-reports) / (1+a.outdoor_m/1000)
  return {activity,walk,score:Math.round((activity+walk)*10)/10,period:a.period_start+'/'+a.period_end}
}

// The same comparison runs in the browser and in the archived route replay.
// The gap is a product margin in quarterly local reports, not a confidence interval.
export function fewerReports(a,b,margin=.2) {
  return ['estimate','fine_estimate'].every(k=>{
    const x=a?.[k], y=b?.[k]
    return Number.isFinite(x) && x>=0 && Number.isFinite(y)
      && y-x+1e-9>=Math.max(.25,margin*y)
  })
}

export const routeLetter = index=>'ABC'[index] || String(index+1)

// Pick again from the remaining options. Pairwise margins are not transitive ties,
// so a pairwise Array.sort comparator would give input-order-dependent results.
function forecastOrder(routes, forecasts, pool, preset) {
  const remaining = pool.slice()
  const ranking = []
  const threshold = preset===100 ? .10 : .20
  const lower = (i,j)=>fewerReports(forecasts[i],forecasts[j],threshold)
  while (remaining.length) {
    const first = remaining[0]
    const contenders = remaining.filter(i=>{
      if (preset===0 || !lower(i,first)) return false
      if (preset===100) return true
      const added = routes[i].duration_s/routes[first].duration_s-1
      return ['estimate','fine_estimate'].every(k=>1-forecasts[i][k]/forecasts[first][k]>=2*added)
    })
    const pick = contenders.find(i=>!contenders.some(j=>lower(j,i))) ?? first
    ranking.push(pick)
    remaining.splice(remaining.indexOf(pick),1)
  }
  return ranking
}

function relative(forecasts, pool, fastest, preset, winner) {
  const lower = (i,j)=>fewerReports(forecasts[i],forecasts[j],.10)
  const clear = (i,j)=>fewerReports(forecasts[i],forecasts[j])
  const improves = pool.filter(i=>lower(i,fastest))
  const best = pool.filter(i=>!pool.some(j=>lower(j,i)))
  const similar = best.length===pool.length
  let reason
  if (similar) reason = 'Expected report levels are similar. We suggest the quickest trip.'
  else if (winner!==fastest) reason = clear(winner,fastest)
    ? 'We expect fewer reports along this walk than on the fastest option.'
    : 'The estimated drop in reports is small. Safety Priority favors it within your time limit.'
  else if (!improves.length) reason = 'No other option clearly reduces expected reports compared with the fastest trip.'
  else if (preset===0) reason = 'This route takes the least time.'
  else reason = 'The drop in expected reports is small for the time added.'
  const labels = forecasts.map((_,i)=>{
    if (!pool.includes(i) || similar) return ''
    if (pool.every(j=>i===j || clear(i,j))) return 'Fewer reports expected'
    if (clear(i,fastest)) return 'Fewer reports than the fastest route'
    if (lower(i,fastest)) return 'Slightly fewer reports expected'
    return ''
  })
  const detail = forecasts.map((_,i)=>{
    if (!pool.includes(i)) return ''
    if (similar) return 'No clear difference in expected reports between these walks.'
    if (lower(i,fastest) && !clear(i,fastest)) return 'This walk has a slightly lower estimate than the fastest walk.'
    if (best.length===1 && best[0]===i) return 'Fewer reports are expected here than on the other walks within your time limit.'
    if (lower(i,fastest)) return 'Fewer reports are expected here than on the fastest walk.'
    if (!best.includes(i)) return 'Another walk within your time limit has fewer expected reports.'
    return 'This walk is close to the lowest estimate for this trip.'
  })
  return {reason,similar,labels,detail,hasImprovement:improves.length>0}
}

export function compareRoutes(routes, cap, priority, reports=60, search=null) {
  const order = routes.map((r,i)=>i).sort((i,j)=>routes[i].duration_s-routes[j].duration_s)
  const fastest = order[0]
  const seconds = i=>routes[i].duration_s-routes[fastest].duration_s
  const pool = order.filter(i=>seconds(i)<=cap*60)
  const preset = priorityPreset(priority)
  const forecasts = routes.map(prediction)
  const reference = forecasts[fastest]
  const useForecast = pool.length>0 && pool.every(i=>{
    const f = forecasts[i]
    return f && reference && Number.isFinite(f.fine_estimate) && f.fine_estimate>=0 &&
      f.period_start===reference.period_start && f.period_end===reference.period_end &&
      f.data_through===reference.data_through && f.method===reference.method
  })
  const scores = routes.map(r=>match(r,reports,useForecast))
  // Only compare complete cohorts. History remains a clearly identified fallback.
  const comparable = pool.length>1 && (useForecast ||
    pool.every(i=>scores[i] && scores[i].period===scores[fastest]?.period))
  let ranked = pool, winner = fastest, reason='', meta={}
  if (!routes.length) return {order,pool,fastest,winner,reason,comparable,useForecast,scores}
  if (routes.length===1) {
    reason = ({
      outside_search_range:'This walk is outside the distance range for alternatives.',
      search_budget_reached:'We found one walk before the search timed out.',
      search_unavailable:'The search for other walks was unavailable.',
    })[search?.reason_code] || 'We found one distinct route for this trip.'
  } else if (pool.length===1) {
    reason = 'Only the fastest route fits your limit. The next option adds '+extraTime(seconds(order[1]))+'.'
  } else if (!comparable) {
    reason = 'No shared data for comparison. We suggest the fastest trip.'
  } else if (useForecast) {
    ranked = forecastOrder(routes,forecasts,pool,preset)
    winner = ranked[0]
    meta = relative(forecasts,pool,fastest,preset,winner)
    reason = meta.reason
  } else {
    const points = i=>Math.round(scores[i].score*10)
    function compare(i,j) {
      const time = seconds(i)-seconds(j)
      if (preset===0) return time
      if (preset===100) return points(j)-points(i) || time
      return points(j)*routes[i].duration_s - points(i)*routes[j].duration_s || time
    }
    ranked = [...pool].sort(compare)
    winner = ranked[0]
    if (pool.every(i=>points(i)<=points(fastest))) reason='All priorities agree on the fastest route.'
    else if (winner===fastest) reason='We suggest the fastest trip.'
    else reason='Past reports and walking distance favor this route over the fastest option.'
  }
  return {...meta,winner,fastest,comparable,scores,useForecast,reason,pool,
    order:[...ranked,...order.filter(i=>seconds(i)>cap*60)]}
}

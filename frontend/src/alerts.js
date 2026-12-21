// Distances are for proximity hints on NYC streets. Check each outdoor leg separately.
export const NEAR = 120
export const BUFFER = 65
const outdoor = new Set(['walk', 'access', 'exit'])
const delta = (a,b) => [a[0]-b[0],a[1]-b[1]]
const cross = (a,b) => a[0]*b[1]-a[1]*b[0]
const along = (p,v,t) => [p[0]+t*v[0],p[1]+t*v[1]]

function project(p,a,b) {
  const [x,y] = delta(p,a), [dx,dy] = delta(b,a)
  const t = (x*dx+y*dy)/(dx*dx+dy*dy || 1)
  return along(a,[dx,dy],Math.max(0,Math.min(1,t)))
}

function intersection(a,b,c,d) {
  const u = delta(b,a), v = delta(d,c), h = delta(c,a)
  const den = cross(u,v)
  if (!den) return null
  const t = cross(h,v)/den, r = cross(h,u)/den
  return t>=0 && t<=1 && r>=0 && r<=1 ? along(a,u,t) : null
}

function inside([x,y],ring) {
  let hit = false
  for (let i=1;i<ring.length;i++) {
    const [a,b] = ring[i-1], [c,d] = ring[i]
    if ((b>y)!==(d>y) && x < (c-a)*(y-b)/(d-b)+a) hit = !hit
  }
  return hit
}

export function walkingPaths(route) {
  const lines = (route?.legs || []).filter(l=>outdoor.has(l.role))
    .map(l=>l.geometry.coordinates).filter(line=>line.length>=2)
  if (!lines.length) return null
  const [lon,lat] = lines[0][0]
  const sy = 111195, sx = sy*Math.cos(lat*Math.PI/180)
  const xy = ([x,y])=>[(x-lon)*sx,(y-lat)*sy]
  const lngLat = ([x,y])=>[lon+x/sx,lat+y/sy]
  const paths = lines.map(line=>line.map(xy))
  const points = paths.flat()
  const xs = points.map(p=>p[0]), ys = points.map(p=>p[1])
  const bounds = [Math.min(...xs)-NEAR,Math.min(...ys)-NEAR,Math.max(...xs)+NEAR,Math.max(...ys)+NEAR]
  return {paths,xy,lngLat,bounds}
}

export function proximity(walk,geometry) {
  if (!walk || !geometry) return null
  const {paths,xy,lngLat,bounds:[w,s,e,n]} = walk
  const {type,coordinates} = geometry
  const area = type==='Polygon'
  const shape = (area?coordinates[0]:type==='Point'?[coordinates]:coordinates).map(xy)
  if (shape.every(([x])=>x<w) || shape.every(([x])=>x>e) ||
      shape.every(([,y])=>y<s) || shape.every(([,y])=>y>n)) return null
  let distance = Infinity, pin
  function check(p,q) {
    const d = Math.hypot(p[0]-q[0],p[1]-q[1])
    if (d<distance) {distance=d;pin=p}
  }
  for (const line of paths) {
    if (area && inside(line[0],shape)) return {distance:0,point:null}
    for (let i=1;i<line.length && distance;i++) {
      const a=line[i-1],b=line[i]
      if (type==='Point') {
        check(shape[0],project(shape[0],a,b))
        continue
      }
      for (let j=1;j<shape.length && distance;j++) {
        const c=shape[j-1],d=shape[j]
        if (Math.min(c[0],d[0])>Math.max(a[0],b[0])+NEAR || Math.max(c[0],d[0])<Math.min(a[0],b[0])-NEAR ||
            Math.min(c[1],d[1])>Math.max(a[1],b[1])+NEAR || Math.max(c[1],d[1])<Math.min(a[1],b[1])-NEAR) continue
        const hit = intersection(a,b,c,d)
        if (hit) check(hit,hit)
        else {
          check(c,project(c,a,b));check(d,project(d,a,b))
          check(project(a,c,d),a);check(project(b,c,d),b)
        }
      }
    }
  }
  return distance<=NEAR ? {distance,point:area?null:lngLat(pin)} : null
}

export function groupAlerts(route,events,now) {
  const walk = walkingPaths(route)
  const nearby=[], mapped=[], other=[]
  for (const item of events) {
    if (item.source!=='community' && item.source!=='notify') continue
    if (item.expires_at && !(Date.parse(item.expires_at)>now)) continue
    if (!item.geometry) continue
    mapped.push(item)
    const match = proximity(walk,item.geometry)
    if (match) nearby.push({...item,...match})
    else if (item.source==='community') other.push(item)
  }
  nearby.sort((a,b)=>a.distance-b.distance)
  return {nearby,mapped,other}
}

export function alertSource(item) {
  if (item.source==='notify') return 'Notify NYC'
  if (item.status==='confirmed') return 'Community confirmed'
  if (item.status==='mixed') return 'Mixed reports'
  if (item.status==='possibly_cleared') return 'May have cleared'
  return 'Unverified'
}

// Discard the precise safety pin as soon as it is selected, before posting.
export function sharedPoint(point,approximate) {
  return point.map(n=>Number(n.toFixed(approximate?3:5)))
}

// An observation expires even if the tab remains open and the last fetch succeeded.
export function weatherNow(data,borough,now=Date.now()) {
  const observed = Date.parse(data?.observed_at)
  if (data?.status!=='ok' || data.borough!==borough || !data.station || !data.area ||
      !Number.isFinite(data.temp_f) || !(observed<=now && now-observed<18*60000) ||
      !(Date.parse(data.expires_at)>now)) return null
  return data
}

// Project only a fresh, accurate fix on a walking trip. Keep each remaining leg
// separate and use distance along the line to compare remaining travel times.
export function remainingWalk(route,location) {
  if (!location || location.stale || !(location.accuracy<=45) ||
      !route?.legs.length || route.legs.some(l=>l.role!=='walk')) return null
  const walk = walkingPaths(route)
  if (!walk || walk.paths.length!==route.legs.length) return null
  const fix = walk.xy(location.coords)
  let closest
  const length = (a,b)=>Math.hypot(...delta(a,b))
  let total = 0
  walk.paths.forEach((line,k)=>{
    for (let i=1;i<line.length;i++) {
      const a=line[i-1],b=line[i], p=project(fix,a,b)
      const offset = length(p,fix)
      if (!closest || offset<closest.offset) closest={k,i,p,offset,along:total+length(a,p)}
      total+=length(a,b)
    }
  })
  if (!closest || closest.offset>45 || closest.along<25 || total-closest.along<25) return null
  const {k,i,p} = closest
  const legs = route.legs.slice(k)
  const geometry = legs[0].geometry
  const origin = walk.lngLat(p)
  legs[0] = {...legs[0],geometry:{...geometry,coordinates:[origin,...geometry.coordinates.slice(i)]}}
  return {origin,along:closest.along,route:{legs,duration_s:Math.round(route.duration_s*(1-closest.along/total))}}
}

// Every replacement must clear all mapped issues on its outdoor portions.
// A line or area is checked in full even if a waypoint search used a single pin.
export function clearAlternatives(routes,events) {
  return routes.filter(route=>{
    const walk = walkingPaths(route)
    return walk && events.every(item=>{
      const match = proximity(walk,item.geometry)
      return !match || match.distance>BUFFER
    })
  }).sort((a,b)=>a.duration_s-b.duration_s)
}

export function detourKey(blockers) {
  return JSON.stringify(blockers.map(a=>[a.id,a.updated_at,a.geometry]).sort((a,b)=>a[0].localeCompare(b[0])))
}

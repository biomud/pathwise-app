import React, { useEffect, useRef, useState } from 'react'
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import { Map, Marker, LngLatBounds, setWorkerUrl } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import Icon, {icons} from './Icon'
import { duration, prediction, routeLetter } from './trip'
import {landmarkData,asPlace} from './landmarks'
import {addPlaces,hideEndpoints,placeLayers,stylePlaces} from './placeLayers'

setWorkerUrl(workerUrl)

const entranceStyle = {type:'circle', paint:{'circle-color':'#3266c6','circle-stroke-color':'white',
  'circle-stroke-width':1.6,'circle-radius':['interpolate',['linear'],['zoom'],10,2,16,6]}}

function setupAlerts(map) {
  map.addSource('issues',{type:'geojson',data:{type:'FeatureCollection',features:[]}})
  map.addLayer({id:'issue-area',source:'issues',type:'fill',filter:['==',['geometry-type'],'Polygon'],
    paint:{'fill-color':'#ea771d','fill-opacity':0.16,'fill-outline-color':'#a84408'}})
  map.addLayer({id:'issue-road',source:'issues',type:'line',filter:['==',['geometry-type'],'LineString'],
    paint:{'line-color':'#ad4a08','line-width':6,'line-dasharray':[1.5,1]}})
  map.addLayer({id:'issue-halo',source:'issues',type:'circle',filter:['==',['geometry-type'],'Point'],
    paint:{'circle-color':'#f98a26','circle-opacity':0.18,'circle-radius':['case',['get','near'],30,19]}})
}

function alertMarker(map,item,coords,near,open) {
  const el = document.createElement('button')
  el.className = 'issue-pin '+(near?'near ':'')+(item.group || 'official')
  const label = item.title+' · '+(item.source==='notify'?'Notify NYC':'Community report')
  el.title = label
  el.setAttribute('aria-label',label)
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
  svg.setAttribute('viewBox','0 0 24 24')
  svg.setAttribute('aria-hidden','true')
  const path = document.createElementNS(svg.namespaceURI,'path')
  const icon = {safety:'shield',environment:'light',street:'street'}[item.group] || 'warning'
  path.setAttribute('d',icons[icon])
  svg.append(path)
  el.append(svg)
  el.onclick=e=>{e.stopPropagation();open(item.id)}
  return new Marker({element:el}).setLngLat(coords).addTo(map)
}

const styleURL = 'https://tiles.openfreemap.org/styles/liberty'
const theme = {
  background: '#f3f3ee', park:'#c1e5bd', landcover_wood:'#b8dfb3', water:'#b8dfea',
  building:'#e5e4e0', road_minor:'#ffffff', road_secondary_tertiary:'#ffffff',
}
async function baseStyle(signal) {
  const response = await fetch(styleURL, {signal})
  if (!response.ok) throw Error()
  const style = await response.json()
  // Road shields are irrelevant to walking and can require missing highway metadata.
  style.layers = style.layers.filter(l => !l.id.includes('shield') && !['building-3d','poi_transit'].includes(l.id))
  // Give building and business names precedence when house numbers compete for space.
  const firstPoi=style.layers.findIndex(layer=>layer['source-layer']==='poi')
  style.layers.splice(Math.max(0,firstPoi),0,{id:'nyc-house-numbers',type:'symbol',source:'openmaptiles',
    'source-layer':'housenumber',minzoom:17,
    layout:{'text-field':['get','housenumber'],'text-font':['Noto Sans Regular'],'text-size':11,'text-padding':5},
    paint:{'text-color':'#747b80','text-halo-color':'white','text-halo-width':1}})
  for (const layer of style.layers) {
    if (placeLayers.includes(layer.id)) stylePlaces(layer)
    if (theme[layer.id]) {
      layer.paint ||= {}
      layer.paint[layer.type + '-color'] = theme[layer.id]
      if (layer.id === 'building') {
        // Liberty normally switches to extrusions at 14. Keep flat footprints under our walks.
        delete layer.maxzoom
        layer.paint['fill-opacity']=.87
        layer.paint['fill-outline-color']='#dfded9'
      }
    }
    // Keep orange reserved for the report overlay, including at phone zoom levels.
    if (/^(road|bridge|tunnel)_(street|minor|secondary_tertiary|primary|trunk_primary|motorway)/.test(layer.id) && layer.type==='line') {
      layer.paint['line-color']=layer.id.endsWith('casing') ? '#d6d5d0' : '#fff'
    }
    if (layer.id.startsWith('highway-name-')) {
      layer.paint = {...layer.paint, 'text-color':'#6c7d89', 'text-halo-color':'#fff', 'text-halo-width':1.5}
    }
  }
  return style
}

function setupRoutes(map) {
  map.addSource('trips', {type:'geojson',data:{type:'FeatureCollection',features:[]}})
  const active = ['==',['get','active'],true]
  const ride = ['==',['get','ride'],true]
  function line(id, filter, color, width, extra = {}) {
    map.addLayer({id, source:'trips', type:'line',filter,
      layout:{'line-cap':'round','line-join':'round'},
      paint:{'line-width':width,'line-color':color,...extra}})
  }
  line('other-edge', ['!',active], '#ffffff', 9)
  line('other', ['!',active], '#8ba3bb', 5.5)
  line('selected-edge',active,'#ffffff',11)
  line('on-foot',['all',active,['!',ride]],'#087f75',7)
  line('rail',['all',active,ride],'#244875',8)
  map.addSource('forecast-path',{type:'geojson',data:{type:'FeatureCollection',features:[]}})
  map.addLayer({id:'predicted-activity',source:'forecast-path',type:'line',
    layout:{'line-cap':'round','line-join':'round'},
    paint:{'line-width':7,'line-color':'#ce7810'}})
  // Reserve space for the paths and HTML pins in MapLibre's label collision pass.
  map.addLayer({id:'path-space',source:'trips',type:'symbol',
    layout:{'symbol-placement':'line','symbol-spacing':38,'text-field':'·',
      'text-font':['Noto Sans Regular'],'text-size':12,'text-padding':7,'text-allow-overlap':true},
    paint:{'text-color':'transparent'}})
  map.addSource('pin-positions',{type:'geojson',data:{type:'FeatureCollection',features:[]}})
  map.addLayer({id:'pin-space',source:'pin-positions',type:'symbol',
    layout:{'text-field':['get','label'],'text-font':['Noto Sans Bold'],'text-size':14,
      'text-offset':['case',['<',['get','offset'],0],['literal',[0,-3.5]],
        ['>',['get','offset'],0],['literal',[0,2]],['literal',[0,0]]],'text-padding':14,'text-allow-overlap':true},
    paint:{'text-color':'transparent'}})
  line('rail-dash',['all',active,ride],'#c5e3ff',2,{'line-dasharray':[3,4]})
}

function fit(map, data, animate = true) {
  if (!map) return
  const bounds = new LngLatBounds()
  for (const p of data.ends) bounds.extend(p.coordinates)
  for (const leg of data.routes[data.selected]?.legs || []) {
    for (const p of leg.geometry.coordinates) bounds.extend(p)
  }
  const narrow = window.innerWidth <= 760
  const bottom = data.sheet === 'mini' ? 85 : Math.round(window.innerHeight * 0.57)
  const top = narrow ? (data.display ? 108 : 83) : 96
  const inset = narrow ? {top, right:88, left:64, bottom:bottom + 50}
    : {top:top+20, bottom:data.display?130:95, left:Math.min(488,window.innerWidth-260), right:130}
  if (inset.top+inset.bottom >= window.innerHeight-50) {
    inset.top = 56
    inset.bottom = Math.min(narrow ? bottom + 35 : 60,window.innerHeight-90)
  }
  map.fitBounds(bounds, {
    padding: inset,
    maxZoom:17, duration:animate ? 380 : 0, retainPadding:false,
  })
}

function placeMarker(map, coords, className, label, anchor='center') {
  const el = document.createElement('div')
  el.className = 'pw-marker ' + className
  if (label) {
    const name = document.createElement('span')
    name.textContent = label
    el.append(name)
  }
  return new Marker({element:el,anchor}).setLngLat(coords).addTo(map)
}

function routeCenter(route) {
  const half = route.legs.reduce((n,l) => n + l.distance_m,0) / 2
  let n = 0
  for (const leg of route.legs) {
    if (n + leg.distance_m >= half) {
      const points = leg.geometry.coordinates
      const i = Math.round((points.length-1)*(half-n)/Math.max(1,leg.distance_m))
      return points[i]
    }
    n += leg.distance_m
  }
}

export default function RouteMap(props) {
  const {ends, routes, selected, picking, location, sheet, onPick, onSelect, onLocate, watching, notify} = props
  const {alerts,nearby,draft,subway} = props
  const root = useRef(null)
  const current = useRef(props)
  const [map, setMap] = useState(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [showForecast,setShowForecast] = useState(true)
  const forecast = prediction(routes[selected])
  const hasHighlights = forecast?.sections?.some(s=>s.highlight===true)
  const display = !!(showForecast && hasHighlights && !picking)
  const [layersOpen, setLayersOpen] = useState(false)
  const [showAlerts,setShowAlerts] = useState(true)
  const [entrances,setEntrances] = useState(false)
  const [loading,setLoading] = useState(false)
  current.current = {...props,display}

  useEffect(()=>{setEntrances(subway)},[subway])

  useEffect(() => {
    const controller = new AbortController()
    let instance
    async function create() {
      try {
        const style = await baseStyle(AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]))
        if (controller.signal.aborted) return
        instance = new Map({
          container:root.current, center:[-73.994,40.733], zoom:14.9, style,
          minZoom:9, maxZoom:19, attributionControl:false, dragRotate:false, pitchWithRotate:false,
          maxBounds:[[-74.65,40.2],[-73.3,41.19]],
        })
        instance.touchZoomRotate.disableRotation()
        instance.once('load', () => {
          setupAlerts(instance)
          setupRoutes(instance)
          landmarkData().then(data=>{
            if (controller.signal.aborted) return
            addPlaces(instance,data)
            hideEndpoints(instance,current.current.ends)
          }).catch(()=>{
            if (!controller.signal.aborted) current.current.notify('Building labels are unavailable. Directions still work.')
          })
          setMap(instance)
          fit(instance, current.current, false)
        })
        instance.on('click', e => {
          const state = current.current
          setLayersOpen(false)
          const place = ()=>instance.queryRenderedFeatures(e.point,{
            layers:placeLayers.filter(id=>instance.getLayer(id))
          }).find(feature=>feature.geometry.type==='Point')
          if (state.picking) {
            const selectedPlace = state.onPlace && place()
            if (selectedPlace) return state.onPlace(asPlace(selectedPlace))
            state.onPick([e.lngLat.lng,e.lngLat.lat])
            return
          }
          if (!instance.getLayer('other')) return
          const issue = instance.queryRenderedFeatures(e.point,{layers:['issue-road','issue-area']})[0]
          if (issue) return state.showAlerts(issue.properties.id)
          if (instance.getLayer('entrances') && instance.getLayoutProperty('entrances','visibility') !== 'none') {
            const entry = instance.queryRenderedFeatures(e.point,{layers:['entrances']})[0]
            if (entry) return state.notify(entry.properties.name + ' · Subway entrance')
          }
          if (state.display) {
            const section = instance.queryRenderedFeatures(e.point,{layers:['predicted-activity']})[0]
            if (section) {
              return state.notify('More reports expected here than along the rest of this walk, based on NYPD history.')
            }
          }
          const other = instance.queryRenderedFeatures(e.point, {layers:['other']})[0]
          if (other) return state.onSelect(Number(other.properties.index))
          const label = place()
          if (label) {
            const point = asPlace(label)
            state.notify(point.label+' · '+point.detail)
          }
        })
        instance.on('error', e => {
          if (!instance.isStyleLoaded() && !e.sourceId) setFailed(true)
        })
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }
    create()
    return () => { controller.abort(); instance?.remove() }
  },[attempt])

  useEffect(() => {
    if (!map) return
    let disposed = false
    hideEndpoints(map,ends)
    // Pin the navigable endpoints. A building pin can be off the street network.
    const path = routes[selected]?.legs
    const snapped = [path?.[0].geometry.coordinates[0],path?.at(-1).geometry.coordinates.at(-1)]
    const occupied=ends.map((point,i)=>({type:'Feature',
      geometry:{type:'Point',coordinates:snapped[i] || point.coordinates},
      properties:{label:point.label,offset:i?-3.5:2}}))
    const pins = ends.map((point,i) => placeMarker(map,snapped[i] || point.coordinates,
      i ? 'destination-pin' : 'start-pin',point.label,i ? 'bottom' : 'center'))
    const features = routes.flatMap((r,index) => r.legs.map(leg => ({
      type:'Feature', properties:{index,active:index===selected,ride:leg.role==='ride'}, geometry:leg.geometry,
    })))
    Promise.resolve(map.getSource('trips').setData({type:'FeatureCollection',features})).catch(() => {
      if (!disposed) current.current.notify('The route line could not load. Directions are still available.')
    })
    const sections = display ? forecast.sections.filter(s=>s.highlight===true) : []
    const colored = sections.map(s=>({type:'Feature',properties:{},
      geometry:{type:'LineString',coordinates:s.coordinates}}))
    Promise.resolve(map.getSource('forecast-path').setData({type:'FeatureCollection',features:colored})).catch(()=>{
      if (!disposed) current.current.notify('Forecast colors are unavailable. Use the route cards.')
    })
    const route = routes[selected]
    if (route) {
      const center = routeCenter(route)
      if (center) occupied.push({type:'Feature',geometry:{type:'Point',coordinates:center},
        properties:{label:'A · 00 min',offset:0}})
      if (center) pins.push(placeMarker(map,center,'trip-label',
        (routes.length>1 && !props.preview ? routeLetter(selected)+' · ' : '')+duration(route.duration_s)))
      for (const leg of route.legs.filter(l => l.role === 'ride')) {
        const coords = leg.geometry.coordinates
        pins.push(placeMarker(map,coords[0],'station-pin',leg.line))
        pins.push(placeMarker(map,coords.at(-1),'station-pin'))
      }
    }
    map.getSource('pin-positions').setData({type:'FeatureCollection',features:occupied})
    fit(map, current.current)
    return () => { disposed = true; pins.forEach(m => m.remove()) }
  },[map,ends,routes,selected,display,forecast,props.preview])

  useEffect(() => {
    if (!map) return
    const resize = () => { map.resize(); fit(map, current.current, false) }
    window.addEventListener('resize',resize)
    if (sheet !== 'full') fit(map, current.current)
    return () => window.removeEventListener('resize', resize)
  },[map,sheet])

  useEffect(() => {
    if (!map) return
    const issues = showAlerts && !picking ? alerts : []
    const matches = new globalThis.Map(nearby.map(a=>[a.id,a]))
    const features = issues.map(item=>({type:'Feature',geometry:item.geometry,
      properties:{id:item.id,near:matches.has(item.id)}}))
    const source = map.getSource('issues')
    Promise.resolve(source.setData({type:'FeatureCollection',features})).catch(()=>{
      if (map.getSource('issues')) current.current.notify('Unable to draw alert areas. Check Alerts for details.')
    })
    const markers = []
    for (const item of issues) {
      const match = matches.get(item.id)
      const pin = item.geometry.type==='Point' ? item.geometry.coordinates : match?.point
      if (pin) markers.push(alertMarker(map,item,pin,!!match,id=>current.current.showAlerts(id)))
    }
    if (!picking && draft) markers.push(placeMarker(map,draft,'issue-pin draft','!'))
    return ()=>markers.forEach(marker=>marker.remove())
  },[map,alerts,nearby,draft,picking,showAlerts])

  useEffect(() => {
    if (!map || !location) return
    const marker = placeMarker(map, location.coords, 'gps' + (location.stale ? ' stale' : ''))
    if (location.center) map.easeTo({center:location.coords, zoom:15.5,
      offset:innerWidth <= 760 ? [0,-innerHeight*0.21] : [190,0]})
    return () => marker.remove()
  },[map,location])

  useEffect(()=>{
    if (!map) return
    if (!entrances) setLoading(false)
    if (map.getLayer('entrances')) {
      map.setLayoutProperty('entrances','visibility',entrances?'visible':'none')
      return
    }
    if (!entrances) return
    const controller = new AbortController()
    async function load() {
      setLoading(true)
      try {
        const res = await fetch('/layers/entrances.geojson',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])})
        if (!res.ok) throw Error()
        const data = await res.json()
        if (controller.signal.aborted) return
        map.addSource('entrances',{type:'geojson',data})
        map.addLayer({id:'entrances',source:'entrances',...entranceStyle},'other-edge')
      } catch {
        if (controller.signal.aborted) return
        setEntrances(false)
        current.current.notify('Subway entrances are unavailable.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    load()
    return ()=>controller.abort()
  },[map,entrances])

  function zoom(step) {
    // Center the zoom on the visible map, clear of the sidebar or bottom sheet.
    const {clientWidth:w,clientHeight:h}=map.getContainer()
    const center=w>760 ? [w/2+180,h/2] : [w/2,sheet==='mini'?(h-85)/2:h*.22]
    map.zoomTo(map.getZoom()+step,{around:map.unproject(center)})
  }

  function tool(icon,title,click,active=false) {
    return <button type="button" onClick={click} title={title} aria-label={title}
      className={active?'active':''} disabled={!map && icon!=='locate'}><Icon name={icon} size={21}/></button>
  }
  return <>
    <div id="map" aria-label="NYC route map" ref={root} className={picking?'picking':''}/>
    {failed && <div className="map-failed">Map unavailable. Written directions still work.
      <button className="link" onClick={() => {setMap(null);setFailed(false);setLoading(false);setAttempt(n=>n+1)}}>Retry map</button></div>}
    <nav className="tools" aria-label="Map controls">
      <div>{tool('layers','Map layers',()=>setLayersOpen(!layersOpen),layersOpen)}</div>
      <div>{tool('fit','Fit trip to map',()=>fit(map,current.current))}
        {tool('locate',watching?'Stop sharing location':'Show my location',onLocate,watching)}</div>
      <div>{tool('plus','Zoom in',()=>zoom(1))}{tool('minus','Zoom out',()=>zoom(-1))}</div>
    </nav>
    {display && !layersOpen && map && !failed && <button className="forecast-key glass" onClick={()=>setLayersOpen(true)}
        aria-label="Map key. Amber means more reports expected. Open map layers">
      <span><i/>Your walk</span><span><i/>More reports expected</span>
    </button>}
    {layersOpen && <aside className="layer-panel glass" aria-label="Map layers">
      <div className="between"><h2>Map layers</h2>
        <button className="round" aria-label="Close layers" onClick={()=>setLayersOpen(false)}><Icon name="close"/></button></div>
      <div className="layer-option">
        <button role="switch" aria-checked={showAlerts} onClick={()=>setShowAlerts(!showAlerts)}>
          <Icon name="bell"/>Nearby alerts<i/></button>
      </div>
      <div className="layer-option">
        <button role="switch" aria-checked={!!forecast && showForecast} disabled={!forecast} onClick={()=>setShowForecast(!showForecast)}>
          <Icon name="route"/>Report highlights<i/></button>
        {forecast && !hasHighlights && <small>No standout stretches</small>}
        {!forecast && <small>Unavailable for this route</small>}
      </div>
      <div className="layer-option">
        <button role="switch" aria-checked={entrances} disabled={loading} onClick={()=>setEntrances(!entrances)}>
          <Icon name="train"/>Subway entrances<i/></button>
        {loading && <small>Loading entrances…</small>}
      </div>
    </aside>}
    <div className="credits"><a href="https://openfreemap.org/" target="_blank" rel="noreferrer">OpenFreeMap</a> · <a href="https://openmaptiles.org/" target="_blank" rel="noreferrer">© OpenMapTiles</a> · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a></div>
  </>
}

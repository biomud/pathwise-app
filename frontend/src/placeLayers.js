// Reuse the symbol artwork, ranking and zoom levels from OpenFreeMap Liberty.
// Keep landmark names when zoomed out. Detailed POIs come from the visible tiles.
export const placeLayers = ['nyc-landmarks','poi_r1','poi_r7','poi_r20']

export function stylePlaces(layer) {
  if (layer.id==='poi_r7') layer.minzoom=15
  layer.filter=['all',layer.filter,['has','name'],['!=',['get','class'],'bus']]
  const icons=['museum','park','garden','cinema','college','library','school','art_gallery',
    'bank','bakery','attraction','monument','music','shop','theatre','pharmacy','cafe',
    'hospital','grocery','restaurant','fast_food','place_of_worship','bar','town_hall']
  layer.layout={...layer.layout,'text-font':['Noto Sans Regular'],
    'icon-image':['match',['get','class'],icons,['get','class'],'university','college','marker'],
    'icon-size':.9,
    'text-field':['coalesce',['get','name_en'],['get','name']],
    'text-padding':10, 'icon-padding':6, 'text-max-width':9}
  layer.paint={...layer.paint,'text-color':'#5d6570','text-halo-width':1.5}
}

export function addPlaces(map,data) {
  const features = data.features.filter(({properties:p})=>p.zoom===12 ||
    ['Landmark','Museum','Terminal'].includes(p.kind))
  map.addSource('nyc-places',{type:'geojson',data:{type:'FeatureCollection',features}})
  map.addLayer({id:'nyc-landmarks',type:'symbol',source:'nyc-places',minzoom:12,
    layout:{
      'icon-image':['match',['get','kind'],'Park','park','Terminal','marker','museum'],
      'icon-size':.95,'icon-padding':6,'text-field':['get','name'],
      'text-anchor':'left','text-offset':[1,0],'text-padding':10,
      'text-font':['Noto Sans Bold'],'text-size':12,'text-max-width':10,
      'symbol-sort-key':['get','zoom'],
    },
    paint:{'text-color':['match',['get','kind'],'Park','#387d50','Terminal','#326598','#745a93'],
      'text-halo-color':'white','text-halo-width':1.6}},'other-edge')
}

// Preserve each provider filter while excluding the start and destination labels.
const originalFilters=new WeakMap()
export function hideEndpoints(map,ends) {
  const hidden=ends.map(p=>p.label)
  if(hidden.includes('Bobst Library')) hidden.push('Elmer Holmes Bobst Library','Elmer Holmes Bobst Library NYU')
  if(hidden.includes('Grand Central')) hidden.push('Grand Central Terminal')
  if (!originalFilters.has(map)) originalFilters.set(map,{})
  const filters=originalFilters.get(map)
  for (const id of placeLayers) {
    if (!map.getLayer(id)) continue
    filters[id] ||= map.getFilter(id) || ['has','name']
    const filter=['all',filters[id],['!',['in',['get','name'],['literal',hidden]]]]
    if (id==='nyc-landmarks') filter.push(['<=',['get','zoom'],['zoom']])
    map.setFilter(id,filter)
  }
}

// One local snapshot powers both map labels and typeahead. Keep address lookup independent.
let catalog

export function landmarkData() {
  if (!catalog) {
    catalog = fetch('/layers/landmarks.geojson',{signal:AbortSignal.timeout(12000)})
      .then(res=>{
        if (!res.ok) throw Error('Places unavailable')
        return res.json()
      }).then(data=>{
        if (data.type!=='FeatureCollection' || !Array.isArray(data.features)) throw Error('Invalid places')
        return data
      }).catch(error=>{catalog=null;throw error})
  }
  return catalog
}

const alias = {
  'empire state building':'esb',
  'metropolitan museum of art':'the met museum',
  'museum of modern art moma':'moma',
  'grand central terminal':'grand central station',
  'times square plaza':'times square',
  'elmer holmes bobst library nyu':'bobst library new york university',
}

function clean(value) {
  return value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'')
    .replace(/['’]/g,'').replace(/&/g,' and ').replace(/[^a-z0-9]+/g,' ').trim()
    .replace(/\bbldg\b/g,'building')
}

export function asPlace(feature) {
  const {name,area,kind,name_en} = feature.properties
  if (!area) return {label:name_en || name,detail:'Map location',kind:'Place',
    coordinates:feature.geometry.coordinates.slice(0,2)}
  const label = kind==='Bridge' && !/bridge/i.test(name) ? name+' Bridge' : name
  return {label,detail:kind+' · '+area,borough:area,kind,
    coordinates:feature.geometry.coordinates.slice(0,2)}
}

export function indexPlaces(data, shortcuts) {
  const records = shortcuts.map(place=>({...place,zoom:11}))
  for (const feature of data?.features || []) {
    records.push({...asPlace(feature),zoom:feature.properties.zoom})
  }
  return records.map(({zoom,...place})=>{
    const name=clean(place.label)
    const alternatives = [name,alias[name],name.replace(/\bnyu\b/g,'new york university'),
      name.replace(/new york university/g,'nyu')].filter(Boolean)
    const names = [...new Set(alternatives)]
    return {place,zoom,name,names,words:clean(names.join(' ')+' '+(place.borough||'')).split(' ')}
  })
}

function samePlace(a,b) {
  if (!a || !b) return false
  const dx=Math.abs(a.coordinates[0]-b.coordinates[0])
  const dy=Math.abs(a.coordinates[1]-b.coordinates[1])
  if (dx<.00006 && dy<.00005) return true
  if (dx>.0015 || dy>.0012) return false
  const x=clean(a.label), y=clean(b.label)
  return x.includes(y) || y.includes(x)
}

export function findPlaces(index, term, other, addresses=[]) {
  const query=clean(term)
  const tokens=query.split(' ')
  const matches=[]
  for (const record of index) {
    const {place,zoom,name,names,words}=record
    let score
    if (!query && zoom===11 && !term.trim()) score=0
    else if (!query) continue
    else if (name===query) score=0
    else if (names.includes(query)) score=1
    else if (name.startsWith(query)) score=2
    else if (names.some(n=>n.startsWith(query))) score=3
    else if (tokens.every(t=>words.some(w=>w.startsWith(t))) && tokens.some(t=>names.some(n=>n.includes(t)))) score=4
    else if (zoom===11 && clean(place.detail).includes(query)) score=5
    else continue
    matches.push({place,score,zoom})
  }
  if (query) matches.sort((a,b)=>a.score-b.score || a.zoom-b.zoom ||
    a.place.label.length-b.place.label.length || a.place.label.localeCompare(b.place.label))
  const options=[]
  function add(place) {
    if (!samePlace(place,other) && !options.some(p=>samePlace(p,place))) options.push(place)
  }
  // Numeric street queries keep address matches first. Avoid letting a broad name crowd out addresses.
  if (/^\d+\s/.test(query)) addresses.forEach(add)
  for (const {place} of matches) {
    if (options.length>=6) break
    add(place)
  }
  addresses.forEach(add)
  return options.slice(0,9)
}

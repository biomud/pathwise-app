import React from 'react'

export const icons={
balance:'M12 3v17m-5 1h10M4 7l8-2 8 2M5 7l-3 7h6L5 7m14 0-3 7h6l-3-7M2 14q3 5 6 0m8 0q3 5 6 0',
walk:'M13 7l-3 6 4 3 1 6M10 13l-1 4-4 5M6 12l1-3 6-2 3 4 4 1 M16 3a1.6 1.6 0 1 0 0 .01',
train:'M7 3h10q3 0 3 3v10q0 3-3 3H7q-3 0-3-3V6q0-3 3-3M4 12h16M8 16h.4m7 0h.5M8 19l-3 3m11-3 3 3M9 6h6',
swap:'M8 20V4l-4 4m4-4 4 4M16 4v16l-4-4m4 4 4-4',gear:'M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2.5 2.5 0 1 0 0 .01M19 17a2.5 2.5 0 1 0 0 .01',
clock:'M21 12a9 9 0 1 1 0-.01M12 7v5l3 2',down:'M6 9l6 6 6-6',right:'M9 6l6 6-6 6',back:'M20 12H4m7-7-7 7 7 7',
layers:'M2 8l10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
locate:'M21 3L3 11l8 2 2 8z',plus:'M5 12h14M12 5v14',minus:'M5 12h14',close:'M5 5l14 14M19 5 5 19',
bolt:'M14 2L4 14h7l-1 8 10-13h-7z',shield:'M12 2c2 2 5 3 9 4 0 9-3 13-9 16C6 19 3 15 3 6c4-1 7-2 9-4M8 12l3 3 5-6',
info:'M21 12a9 9 0 1 1 0-.01M12 11v5m0-9v.4',go:'M3 10L10 3q2-2 4 0l7 7q2 2 0 4l-7 7q-2 2-4 0l-7-7q-2-2 0-4M9 15v-4h7m-2-2 2 2-2 2',
fit:'M3 9V4h5M16 4h5v5M21 15v5h-5M8 20H3v-5M15 12a3 3 0 1 0 0 .01',check:'M4 12l5 5L20 6',
pin:'M19 10c0 5-7 12-7 12S5 15 5 10a7 7 0 1 1 14 0M14.5 10a2.5 2.5 0 1 0 0 .01',
warning:'M12 3 2 21h20L12 3zm0 6v5m0 3v.5',
route:'M6 7a2.5 2.5 0 1 1 .01 0M18 22a2.5 2.5 0 1 1 .01 0M6 7v2q0 3 3 3h6q3 0 3 3v2'
};

icons.weather = 'M9 14V5a3 3 0 0 1 6 0v9a4.5 4.5 0 1 1-6 0M12 8v9m0 0v1m6-12h2m-2 4h2'
icons.street = 'M9 3 3 21M15 3l6 18M12 3v3m0 5v3m0 4v3'
icons.light = 'M9 17q0-2-2-4a7 7 0 1 1 10 0q-2 2-2 4H9M10 21h4'
icons.bell = 'M4 17h16c-2-2-2-4-2-7a6 6 0 0 0-12 0c0 3 0 5-2 7M10 20q2 3 4 0M12 4V2'
icons.flag = 'M5 22V4q3-3 7 0t7 0v10q-3 3-7 0t-7 0'
icons.landmark = 'M3 21h18M5 21V7h14v14M9 7V3h6v4M9 11h1m4 0h1m-6 4h1m4 0h1m-4 6v-3h2v3'
icons.search = 'M17 17l5 5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0'
icons.up = 'M6 15l6-6 6 6'
icons.arrow = 'M5 12h14m-6-6 6 6-6 6'
icons.map = 'M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3ZM9 3v15M15 6v15'
export default function Icon({name, size = 20}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true"
    stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
    <path d={icons[name]} />
  </svg>
}

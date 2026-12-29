const paths = {
  wave: 'M2 10v4m4-8v12m4-15v18m4-14v10m4-12v14m4-9v4',
  library: 'M3 5v14M8 5v14M13 5v14m4-14 4 14',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4 2.83c-1 .4-1 1.17-1 2.17m0 3h.01',
  settings:
    'M9 4 10 2h4l1 2 2 1 2-.5 2.5 3.8L19 10v4l1.5 1.7-2.5 3.8-2-.5-2 1-1 2h-3l-1-2-2-1-2 .5-2.5-3.8L4 14v-4L2.5 8.3 5 4.5l2 .5zM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  spark:
    'm10 3 2.1 6.8L19 12l-6.9 2.2L10 21l-2.2-6.8L1 12l6.8-2.2zM19 1v6m-3-3h6m-3 13v5m-2.5-2.5h5',
  sliders:
    'M3 6h10m4 0h4M3 12h4m4 0h10M3 18h10m4 0h4M17 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M11 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
  dice: 'm3.1 10.2 7.1-7.1q1.8-1.8 3.6 0l7.1 7.1q1.8 1.8 0 3.6l-7.1 7.1q-1.8 1.8-3.6 0l-7.1-7.1q-1.8-1.8 0-3.6M7 12h.3m4.5 0h.3m4.5 0h.3',
  note: 'M8 17V5l12-2v12M8 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0m12-2a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  guitar:
    'M14 8 19 3l2 2-5 5M15 11c2 5-2 4-3 7-1 4-5 5-8 2s-2-7 2-8c3-1 2-5 7-3m-2 4 6-6m-7 7h.1m-5.1 2 3 3',
  bolt: 'M14 2 4 14h7l-1 8 10-13h-7z',
  disc: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0M6 11a6 6 0 0 1 5-5m7 7a6 6 0 0 1-5 5',
  leaf: 'M3 21 14 10m-9 8C-1 5 13 7 20 3c1 13-4 20-15 15Z',
  chip: 'M7 5h10q2 0 2 2v10q0 2-2 2H7q-2 0-2-2V7q0-2 2-2M9 9h6v6H9zM9 2v3m6-3v3m-6 14v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  down: 'm5 9 7 7 7-7',
  pencil: 'm4 15 12-12q1-1 2 0l3 3q1 1 0 2L9 20l-6 1zm9-9 5 5',
  download: 'M12 3v12m-5-5 5 5 5-5M3 16v3q0 2 2 2h14q2 0 2-2v-3',
  loop: 'm15 2 4 4-4 4m4-4H7q-4 0-4 4v2m6 10-4-4 4-4m-4 4h12q4 0 4-4v-2',
  play: 'M6 4Q6 2 8 3L21 11Q22 12 21 13L8 21Q6 22 6 20Z',
  pause: 'M5 4h4v16H5zM15 4h4v16h-4z',
  next: 'M4 5 15 12 4 19ZM18 5h2v14h-2z',
  prev: 'M20 5 9 12 20 19ZM4 5h2v14H4z',
  sound: 'M3 9h4l5-5v16l-5-5H3zM16 8q3 4 0 8m3-11q5 7 0 14',
  mute: 'M3 9h4l5-5v16l-5-5H3zM16 9l6 6m0-6-6 6',
  x: 'm5 5 14 14M19 5 5 19',
  copy: 'M9 9h12v12H9zM4 15H3V3h12v2',
  piano: 'M3 5h18v14H3zM8 5v14m8-14v14M6 5v8h3V5m6 0v8h3V5',
  file: 'M5 2h9l5 5v15H5zM13 2v6h6M9 12h6m-6 5h4',
  trash: 'M3 6h18m-15 0 1 15h10l1-15M9 6V3h6v3M10 10v7m4-7v7',
};
export function icon(name) {
  const solid = ['play', 'pause', 'prev', 'next'].includes(name);
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="${solid ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${solid ? 1 : 1.8}" stroke-linejoin="round" stroke-linecap="round"><path d="${paths[name]}"/></svg>`;
}

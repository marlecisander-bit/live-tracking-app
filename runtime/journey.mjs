import {compute} from '../supabase/functions/gps-worker/engine.ts';

// One planner per published version and uninterrupted stream. Never forward
// internal vehicle IDs, route geometry, speed samples or raw planner state.
export function planner(mapVersion) {
  const stops = mapVersion.map_data.features.filter(f => f.properties?.active !== false &&
    f.properties?.pointType === 'stop' && f.geometry?.type === 'Point')
    .map(f => f.properties).sort((a,b)=>Number(a.stopNumber)-Number(b.stopNumber));
  const routes=mapVersion.map_data.features.filter(f=>f.properties?.active!==false &&
    f.properties?.objectType==='route' && f.geometry?.type==='LineString');
  const sequence=routes[0]?.properties.stopSequence;
  if (routes.length!==1 || !Array.isArray(sequence) || stops.length<2 ||
      new Set(stops.map(s=>s.objectId)).size!==stops.length ||
      !stops.every((s,i)=>s.objectId && s.objectId===sequence[i] && String(s.stopNumber)===String(i+1))) {
    throw Error('Unverified stop order');
  }
  const terminal=sequence.length===stops.length;
  if (!terminal && (sequence.length!==stops.length+1 || sequence.at(-1)!==sequence[0])) throw Error('Unverified loop');
  let runtime;
  return function advance(point, now) {
    if (!runtime || now-Date.parse(runtime.latest.source_recorded_at)>=90000) {
      runtime = {revision:0,source_run:1,continuity:'unknown'};
    }
    const result = compute({runtime,terminal,vehicle:{external_id:'public', project_id:'public'},mapVersion},point,now);
    if (result.skipped) return null;
    const {gps,state,continuity} = result.payload;
    runtime = {revision:gps.id,source_run:1,latest:gps,planner_state:state,continuity};
    const op = state.operational_state;
    const current = stops[op.currentStop-1], next = stops[op.nextStop-1];
    const parked = current && op.movement==='STATIONARY' && op.outside===0;
    const moving = next && op.currentStop===null && op.movement==='MOVING' &&
      Number.isFinite(op.etaSeconds) && op.etaSeconds>=0;
    if (op.skipCandidate!=null || (!parked && !moving)) return null;
    const stamp = point.source_recorded_at;
    return {
      type:'shkodra:journey', version:1, unavailable:false,
      phase:parked?'PARKED':'EN_ROUTE',
      movement:parked?'At stop: '+current.name:'Heading to: '+next.name,
      lastObservationAt:stamp, statusValidUntil:new Date(Date.parse(stamp)+90000).toISOString(),
      confidence:{position:'live',eta:moving?'valid':'unavailable'},
      stops:stops.map(stop=>({
        id:stop.objectId,number:String(stop.stopNumber),label:stop.name,
        state:stop===current?'current':stop===next?'next':Number(stop.stopNumber)===op.lastDeparted?'departed':'upcoming',
        passed:stop!==current && op.completedStops.includes(Number(stop.stopNumber)),
        eta:moving && stop===next ? op.etaSeconds<60?'Less than 1 min':'~'+Math.round(op.etaSeconds/60)+' min':''
      }))
    };
  };
}

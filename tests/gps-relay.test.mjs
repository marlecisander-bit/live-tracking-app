import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../runtime/gps-relay.mjs';
import { serve } from '../runtime/serve-gps.mjs';

const day = { open:'09:00', close:'16:00' };
const week = { enabled:true, time_zone:'Europe/Tirane', week:Array(7).fill(day) };
const start = Date.parse('2026-01-05T08:00:00Z');
const end = start + 7*3600000;
function setup() {
  const s = {now:start, time:0, hours:week, calls:[], events:[], override:{}};
  s.response = () => Response.json({markers:[{uid:42,lat:42.07,lng:19.5,ora:s.now,viteza:10,directie:0,...s.override}]});
  s.relay = createRelay({token:'secret',uid:'42',automatic:false,now:()=>s.now,clock:()=>s.time,schedule:()=>s.hours,
    fetcher:(url,{signal}) => {
      assert.equal(new URL(url).hostname,'track.scorpiontrack.ro');
      s.calls.push(signal);
      return s.response();
    }});
  s.subscribe = () => s.relay.subscribe(e=>s.events.push(e));
  s.tick = async (ms=0) => {s.now+=ms; s.time+=ms; await s.relay.tick(); return s.events.at(-1);};
  return s;
}
test('one account budget for 100 viewers, idle, reconnects and clock jumps',async()=>{
  const s=setup();
  await s.tick();
  assert.equal(s.calls.length,0);
  const stops=Array.from({length:100},s.subscribe);
  assert.deepEqual(await s.tick(),{state:'live',lat:42.07,lng:19.5,recorded:start,until:start+4000});
  assert.equal(s.events.length,100);
  s.now+=3000;
  await s.tick(999);
  assert.equal(s.calls.length,1);
  stops.forEach(stop=>stop());
  const stop=s.subscribe();
  assert.deepEqual(await s.tick(),{state:'unavailable'});
  await s.tick(1);
  assert.equal(s.calls.length,2);
  stop();
  await s.tick(1000);
  assert.equal(s.calls.length,2);
});
test('invalid, disabled and closed schedules never poll or expose a fix',async()=>{
  const s=setup();s.subscribe();
  for (s.hours of [null,{}, {...week,enabled:false},{...week,week:[]},{...week,time_zone:'UTC'}]) {
    assert.deepEqual(await s.tick(1000),{state:'unavailable'});
  }
  s.hours=week;
  s.now=start-1;
  assert.deepEqual(await s.tick(),{state:'closed'});
  assert.equal(s.calls.length,0);
  s.override.ora=start-1;
  assert.deepEqual(await s.tick(1),{state:'unavailable'});
  s.now=end-1001;s.override={};
  assert.equal((await s.tick(1000)).until,end);
  assert.deepEqual(await s.tick(1),{state:'closed'});
  assert.equal(s.calls.length,2);
});
test('summer time and overnight service in Tirana',async()=>{
  const s=setup();s.subscribe();
  s.now=Date.parse('2026-07-06T07:00Z');
  assert.equal((await s.tick()).state,'live');
  s.hours={...week,week:[{open:'23:00',close:'01:00'},null,null,null,null,null,null]};
  s.now=Date.parse('2026-07-06T22:59:58Z');
  assert.equal((await s.tick(1000)).state,'live');
  assert.deepEqual(await s.tick(1000),{state:'closed'});
});
test('in-flight work does not overlap and late responses cannot cross closing',async()=>{
  const s=setup();s.subscribe();s.now=end-1500;
  const {promise,resolve}=Promise.withResolvers();
  const response=s.response();
  s.response=()=>promise;
  const pending=s.tick();
  await s.tick(1000);
  assert.equal(s.calls.length,1);
  await s.tick(500);
  assert.ok(s.calls[0].aborted);
  resolve(response);await pending;
  assert.ok(s.events.every(e=>!('lat' in e)));
});
test('duplicate, older, future, wrong vehicle, jump and expired fixes',async()=>{
  const s=setup();s.subscribe();s.now+=5000;
  const first=await s.tick();
  for (s.override of [{ora:first.recorded,lat:42.07001},{ora:first.recorded-1},{ora:end},{uid:100},{lat:43}]) {
    assert.equal((await s.tick(1000)).recorded,first.recorded);
  }
  s.override={ora:first.recorded};
  assert.deepEqual(await s.tick(85000),{state:'delayed',recorded:first.recorded,until:s.now+4000});
  s.override={};
  assert.equal((await s.tick(1000)).state,'live');
});
test('provider backoff respects Retry-After even after reconnect',async()=>{
  const s=setup();const stop=s.subscribe();
  s.response=()=>new Response(null,{status:429,headers:{'retry-after':'10'}});
  assert.deepEqual(await s.tick(),{state:'unavailable'});
  stop();s.subscribe();await s.tick(9999);
  assert.equal(s.calls.length,1);
  await s.tick(1);assert.equal(s.calls.length,2);
});
test('HTTP stream restricts browser origin and does not cache or leak credentials',async t=>{
  const s=setup(),origin='https://example.org',server=serve(s.relay,origin);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const url='http://127.0.0.1:'+server.address().port+'/events';
  assert.equal((await fetch(url)).status,403);
  const res=await fetch(url,{headers:{origin}});
  assert.match(res.headers.get('cache-control'),/no-store/);
  await s.tick();
  const reader=res.body.getReader();
  let body='';
  while(!body.includes('data:')) body+=new TextDecoder().decode((await reader.read()).value);
  assert.match(body,/"state":"live"/);
  assert.doesNotMatch(body,/secret|uid|token/);
  await reader.cancel();
});

import { provider } from '../runtime/scorpion.mjs';
const link = 'https://track.scorpiontrack.ro/TrackingTool/?t=example';
test('share link pins one validated vehicle and parses provider JSONP with string timestamps',()=>{
  const {endpoint,read}=provider({link});
  assert.equal(endpoint.origin,'https://track.scorpiontrack.ro');
  assert.equal(endpoint.pathname,'/TrackingTool/src/getPosition.ashx');
  assert.equal(endpoint.searchParams.get('t'),'example');
  const marker={uid:123,lat:42.07,lng:19.5,ora:String(start/1000),viteza:0,directie:0};
  const jsonp=markers=>'collector('+JSON.stringify({markers})+');';
  assert.throws(()=>read(jsonp([marker,{...marker,uid:456}]),start));
  assert.throws(()=>read(jsonp([{...marker,uid:456,lat:999}]),start));
  assert.equal(read(jsonp([marker]),start).source_recorded_at,new Date(start).toISOString());
  assert.throws(()=>read(jsonp([{...marker,uid:456}]),start));
  assert.throws(()=>provider({link,uid:'456'}).read(jsonp([marker]),start));
});
test('rejects ambiguous credentials and unrelated links without disclosing token',()=>{
  for (const config of [{link,token:'extra'},{link:link+'&t=extra'},{link:link.replace('https:', 'http:')},
    {link:link.replace('.ro/', '.ro.invalid/')},{link:'invalid'},{link:link.replace('example','')}]) {
    assert.throws(()=>provider(config),e=>!e.message.includes('example'));
  }
});

import {planner} from '../runtime/journey.mjs';
import {fixture} from './relay-map.mjs';
test('verified four-stop itinerary and five-stop loop use their own geometry',()=>{
  for (const terminal of [true,false]) {
    const map=fixture(terminal);
    const advance=planner(map);
    const read=(longitude,latitude,speed_kmh,ms=0)=>advance({longitude,latitude,speed_kmh,source_recorded_at:new Date(start+ms).toISOString()},start+ms);
    const moving=read(19.52,42.07,20);
    assert.equal(moving.stops[1].state,'next');
    assert.match(moving.stops[1].eta,/min/);
    assert.equal(moving.stops.length,terminal?4:5);
    assert.equal(read(19.52,42.07,20),null);
    const parked=read(19.53,42.07,0,60000);
    assert.equal(parked.phase,'PARKED');
    assert.equal(parked.stops[1].state,'current');
    assert.equal(parked.confidence.eta,'unavailable');
    const last=read(19.51,42.09,0,160000);
    assert.equal(last.stops.some(s=>s.state==='next'),!terminal);
    assert.equal(read(19.7,42.3,35,300000),null);
    map.map_data.features.at(-1).properties.stopSequence.reverse();
    assert.throws(()=>planner(map));
  }
});

import {createHub} from '../supabase/functions/gps-stream/session.mjs';
test('active legacy collector permits readiness checks but blocks all provider traffic',async()=>{
  let requests=0;
  const {promise,resolve}=Promise.withResolvers();
  const subscribe=createHub({now:()=>start,env:()=> 'fake',channel:async()=>({close(){}}),
    connect:()=>({acquire:async()=>true,alive:()=>true,close(){},
      config:async()=>({scheduled:true,credential_env:'SCORPION_TOKEN_TEST',uid:'42',hours:week,maps:[fixture(false),fixture()]})}),
    fetcher:()=>{requests++;throw Error('unexpected provider request');}});
  const stop=subscribe(resolve);
  try {assert.deepEqual(await promise,{state:'standby'});assert.equal(requests,0);}finally {stop();}
});

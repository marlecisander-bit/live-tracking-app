import postgres from 'npm:postgres@3.4.8';
import {createClient} from 'npm:@supabase/supabase-js@2.116.0';
import {createHub} from './session.mjs';
import {connection} from './db.mjs';

const env=name=>Deno.env.get(name);
const encoder=new TextEncoder();
async function channel(receive) {
  // Keep the internal bus unguessable and separate from public Realtime topics.
  const key=env('TRACKING_PROCESSOR_SECRET');
  if(!key || key.length<32) throw Error('Missing channel secret');
  const digest=await crypto.subtle.digest('SHA-256',encoder.encode('gps-stream-v1:'+key));
  const topic=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
  const client=createClient(env('SUPABASE_URL'),env('SUPABASE_ANON_KEY'),
    {auth:{persistSession:false,autoRefreshToken:false}});
  const bus=client.channel(topic,{config:{broadcast:{self:false}}})
    .on('broadcast',{event:'fix'},({payload})=>receive(payload));
  const close=async()=>{await client.removeChannel(bus);client.realtime.disconnect();};
  try {
    await new Promise((resolve,reject)=>bus.subscribe(status=>{
      if(status==='SUBSCRIBED') resolve();
      if(['CHANNEL_ERROR','CLOSED','TIMED_OUT'].includes(status)) reject(Error('Channel unavailable'));
    },5000));
  } catch(error){await close();throw error;}
  return {close,publish:payload=>{void bus.send({type:'broadcast',event:'fix',payload}).catch(()=>{});}};
}
const subscribe=createHub({env,channel,connect:()=>connection(postgres,env('SUPABASE_DB_URL'))});
Deno.serve(req=>{
  const key=req.headers.get('apikey');
  const keys=Object.values(JSON.parse(env('SUPABASE_PUBLISHABLE_KEYS')||'{}'));
  if(req.method!=='GET'||!key||!(key===env('SUPABASE_ANON_KEY')||keys.includes(key))) {
    return new Response(null,{status:403});
  }
  let release;
  const body=new ReadableStream({
    start(out){
      let closed=false;
      const stop=subscribe(event=>{
        if(closed) return;
        if(out.desiredSize<=0) return release();
        out.enqueue(encoder.encode('data: '+JSON.stringify(event)+'\n\n'));
      });
      const timer=setTimeout(()=>release(),110000);
      release=()=>{
        if(closed)return;
        closed=true;
        clearTimeout(timer);
        req.signal.removeEventListener('abort',release);
        stop();
        try{out.close();}catch{/* already cancelled */}
      };
      out.enqueue(encoder.encode('retry: 1500\n\n'));
      req.signal.addEventListener('abort',release,{once:true});
      if(req.signal.aborted) release();
    },
    cancel(){release?.();}
  });
  return new Response(body,{headers:{'Content-Type':'text/event-stream','Cache-Control':'no-store, no-transform'}});
});

import {planner} from '../../../runtime/journey.mjs';
import {createRelay} from '../../../runtime/gps-relay.mjs';

// Each Edge isolate multiplexes its viewers. Only the session holding the
// project-wide lock may contact ScorpionTrack. Followers only listen.
export function createHub({connect, channel, env, now=Date.now, fetcher=fetch}) {
  const viewers=new Set();
  let controller, running;
  const send=event=>{
    if (event.until && event.until<=now()) return;
    for(const viewer of viewers) viewer(event);
  };
  function pause(ms,signal) {
    return new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};
      const timer=setTimeout(done,ms);
      signal.addEventListener('abort',done,{once:true});
      if(signal.aborted) done();
    });
  }
  async function run(signal) {
    let db, bus, stop, last=0, leader=false;
    try {
      bus=await channel(event=>{
        if(signal.aborted || leader || !event) return;
        if(event.state==='live' && !(event.until>now() && event.until<=now()+5000)) return;
        last=now();
        send(event);
      });
      while(!signal.aborted && !leader) {
        if(!last || now()-last>5000) {
          db=await connect();
          leader=await db.acquire();
          if(!leader) {await db.close(); db=null;}
        }
        if(!leader) await pause(3000,signal);
      }
      if(signal.aborted) return;
      // Allow the previous owner to finish its last provider start.
      await pause(1100,signal);
      if(signal.aborted) return;
      const config=await db.config();
      if(!config || !/^SCORPION_TOKEN_[A-Z0-9_]+$/.test(config.credential_env) ||
          !env(config.credential_env) || !config.uid) {
        send({state:'unavailable'});
        return;
      }
      if(config.scheduled) {
        // Deployment check only. Fail closed while the existing collector runs.
        if (config.maps.length!==2 || !config.hours.enabled ||
            !globalThis.serviceHours.evaluate(config.hours,now()).configured) return;
        config.maps.forEach(map=>planner(map));
        send({state:'standby'});
        return;
      }
      let hours=config.hours, validUntil=now()+35000;
      const relay=createRelay({token:env(config.credential_env),uid:config.uid,maps:config.maps,
        now,fetcher,schedule:()=> !signal.aborted && db.alive() && now()<validUntil ? hours : null});
      let lastSent=0, state;
      stop=relay.subscribe(event=>{
        if(signal.aborted) return;
        if(!event.until && event.state===state && now()-lastSent<3000) return;
        state=event.state;
        lastSent=now();
        send(event);
        bus.publish(event);
      });
      while(!signal.aborted && db.alive()) {
        await pause(30000,signal);
        if(signal.aborted) break;
        const check=await db.check();
        if(!check || check.scheduled || check.uid!==config.uid || check.credential_env!==config.credential_env || !db.alive()) break;
        hours=check.hours;
        validUntil=now()+35000;
      }
    } finally {
      stop?.();
      await Promise.allSettled([db?.close(),bus?.close()]);
    }
  }
  function start(){
    if(!viewers.size || running) return;
    controller=new AbortController();
    const signal=controller.signal;
    running=run(signal).catch(()=>{}).finally(async()=>{
      if(!signal.aborted) {send({state:'unavailable'});await pause(5000,signal);}
      running=null;
      start();
    });
  }
  return function subscribe(viewer) {
    viewers.add(viewer);
    start();
    return ()=>{
      viewers.delete(viewer);
      if(!viewers.size) controller.abort();
    };
  };
}

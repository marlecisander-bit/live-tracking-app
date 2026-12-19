// Session-mode connection only. Closing it releases the lock even if the
// isolate reaches its duration limit. No transaction pooling or writes.
export function connection(postgres,url) {
  if(!url || (new URL(url).port||'5432')!=='5432') throw Error('Direct connection required');
  let alive=true;
  const sql=postgres(url,{max:1,prepare:false,connect_timeout:4,max_lifetime:0,idle_timeout:0,
    onclose:()=>{alive=false;},connection:{application_name:'gps-stream',statement_timeout:4000}});
  const check=async()=>{
    const [row]=await sql`
      select p.id,b.tracker_uid uid,b.credential_env,
        json_build_object('enabled',h.enabled,'time_zone',h.time_zone,'week',h.week) hours,
        exists(select 1 from cron.job where active and (jobid=1 or command ilike '%gps-worker%')) scheduled
      from public.projects p join public.vehicles v on v.project_id=p.id and v.external_id=p.default_vehicle_id
      join tracking_private.bindings b on b.vehicle_id=v.external_id and b.active
      join public.vehicle_service_hours h on h.vehicle_id=v.external_id
      where p.is_public and p.slug='sightseeing-shkodra'`;
    return row;
  };
  return {
    alive:()=>alive,
    async acquire(){
      const [row]=await sql`select pg_try_advisory_lock(772925, 1341) acquired`;
      return alive && row.acquired;
    },
    check,
    async config(){
      const row=await check();
      if(!row) return row;
      const maps=await sql`select id::integer id,map_data from public.map_versions
        where project_id=${row.id} and status='published' and (id=135 or id=(
          select id from public.map_versions where project_id=${row.id} and status='published'
          order by published_at desc nulls last,id desc limit 1))
        order by published_at desc nulls last,id desc`;
      return {...row,maps};
    },
    close:()=>sql.end({timeout:1})
  };
}

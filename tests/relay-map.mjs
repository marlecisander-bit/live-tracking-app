export function fixture(terminal=true) {
  const coords=[[19.51,42.07],[19.53,42.07],[19.53,42.09],[19.51,42.09]];
  if(!terminal) coords.push([19.49,42.08]);
  const stops=coords.map((coordinates,i)=>({type:'Feature', geometry:{type:'Point',coordinates},
    properties:{objectId:'stop'+i,stopNumber:i+1,pointType:'stop',name:'Synthetic '+(i+1)}}));
  const order=stops.map(s=>s.properties.objectId);
  if(!terminal){coords.push(coords[0]);order.push(order[0]);}
  return {id:terminal?135:121,map_data:{type:'FeatureCollection',features:[...stops,
    {type:'Feature',geometry:{type:'LineString',coordinates:coords},
      properties:{objectType:'route',name:'Synthetic Route',stopSequence:order,productSlug:terminal?'winter':'daily'}}]}};
}

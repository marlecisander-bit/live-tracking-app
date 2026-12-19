import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createRelay } from './gps-relay.mjs';

export function serve(relay, origin) {
  if (new URL(origin).origin !== origin) throw Error('Expected exact website origin');
  return createServer((req, res) => {
    if (req.url !== '/events' || req.method !== 'GET' || req.headers.origin !== origin) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type':'text/event-stream',
      'Cache-Control':'no-store, no-transform',
      'Access-Control-Allow-Origin':origin,
      'X-Accel-Buffering':'no',
      'Vary':'Origin'
    });
    res.write('retry: 3000\n\n');
    let last;
    const unsubscribe = relay.subscribe(event => {
      if (!event.until && last === event.state) return;
      last = event.state;
      if (!res.write('data: ' + JSON.stringify(event) + '\n\n')) res.destroy();
    });
    const heartbeat = setInterval(() => { if (!res.write(': ping\n\n')) res.destroy(); }, 15000);
    res.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  });
}

if (import.meta.main) {
  const { GPS_HOURS_FILE, GPS_SITE_ORIGIN, SCORPION_LINK, SCORPION_TOKEN, SCORPION_UID, PORT } = process.env;
  if (!GPS_HOURS_FILE) throw Error('Missing GPS_HOURS_FILE');
  const relay = createRelay({link:SCORPION_LINK, token:SCORPION_TOKEN, uid:SCORPION_UID,
    schedule:() => JSON.parse(readFileSync(GPS_HOURS_FILE, 'utf8'))});
  serve(relay, GPS_SITE_ORIGIN).listen(Number(PORT || 55777), '127.0.0.1');
}

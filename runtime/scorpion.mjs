import { normalize } from '../supabase/functions/gps-worker/engine.ts';

// Never request a configurable host. Extract only the credential from a share link.
export function provider({ link, token, uid }) {
  if (link) {
    const url = URL.parse(link);
    if (token || !url || url.origin !== 'https://track.scorpiontrack.ro' ||
        url.username || url.password || url.pathname !== '/TrackingTool/' ||
        url.searchParams.getAll('t').length !== 1) throw Error('Invalid ScorpionTrack configuration');
    token = url.searchParams.get('t');
  }
  if (!token || !token.trim() || (!link && !uid)) throw Error('Missing tracker credentials');
  const endpoint = new URL('https://track.scorpiontrack.ro/TrackingTool/src/getPosition.ashx');
  endpoint.search = new URLSearchParams({ t: token, format: 'json', callback: 'collector' });
  let binding = uid ? String(uid) : null;

  function read(text, now) {
    if (binding) return normalize(text, binding, now);
    // A single-vehicle share can bootstrap its binding. Never switch vehicles
    // on reconnect or take the first marker from a fleet.
    const body = text.trim().replace(/^collector\s*\(([\s\S]*)\)\s*;?$/, '$1');
    const markers = JSON.parse(body)?.markers;
    const id = markers?.[0]?.uid;
    if (!Array.isArray(markers) || markers.length !== 1 ||
        !(Number.isSafeInteger(id) || (typeof id === 'string' && /^\d+$/.test(id)))) {
      throw Error('PROVIDER_BINDING');
    }
    const point = normalize(text, String(id), now);
    binding = String(id);
    return point;
  }
  return { endpoint, read };
}

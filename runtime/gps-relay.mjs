import {planner} from './journey.mjs';
import '../frontend/js/shared/service-hours.js';
import { provider } from './scorpion.mjs';
import { limitedText } from '../supabase/functions/gps-worker/limited.ts';

const minute = 60_000;
const freshness = 90_000;
const nextMinute = t => t - t % minute + minute;
function open(hours, time) {
  return hours?.enabled === true && globalThis.serviceHours.evaluate(hours, time).open;
}

function acceptable(previous, fix, now, hours) {
  if (fix.recorded > now || now - fix.recorded >= freshness) return false;
  // Reject pre-opening fixes, including a short closure between two shifts.
  for (let t = fix.recorded; t <= now; t = nextMinute(t)) if (!open(hours, t)) return false;
  if (!previous || now - previous.recorded >= freshness) return true;
  const seconds = (fix.recorded - previous.recorded) / 1000;
  const metres = 111320 * Math.hypot(fix.lat - previous.lat,
    (fix.lng - previous.lng) * Math.cos(previous.lat * Math.PI / 180));
  return seconds > 0 && metres <= 50 * seconds + 20;
}

// One instance per provider account. The monotonic rate gate survives viewer churn.
export function createRelay({ link, token, uid, schedule, maps = [], fetcher = fetch, now = Date.now,
  clock = () => performance.now(), automatic = true }) {
  const {endpoint, read} = provider({link, token, uid});
  const viewers = new Set();
  const planners = new Map();
  let previous, delayed, active, timer, next = 0, failures = 0;
  function broadcast(event) {
    for (const send of viewers) send(event);
  }
  function reset() {
    planners.clear();
    previous = undefined;
    delayed = undefined;
    active?.abort();
  }
  function check() {
    if (!viewers.size) return;
    try {
      const hours = schedule();
      if (open(hours, now())) return hours;
      reset();
      broadcast({state: hours?.enabled === true ? 'closed' : 'unavailable'});
    } catch {
      reset();
      broadcast({state: 'unavailable'});
    }
  }
  function publish(hours) {
    const time = now();
    if (!open(hours, time)) return check();
    const boundary = nextMinute(time);
    const until = Math.min(time + 4000, open(hours, boundary) ? Infinity : boundary);
    if (!previous || !acceptable(null, previous, time, hours)) {
      planners.clear();
      previous = undefined;
      if (delayed && time < delayed.expires && open(hours, delayed.recorded)) {
        broadcast({state:'delayed', recorded: delayed.recorded, until});
      } else broadcast({state:'unavailable'});
      return;
    }
    broadcast({state:'live', ...previous, until:Math.min(until, previous.recorded + freshness)});
  }
  async function tick() {
    const hours = check();
    if (!hours) return;
    if (active || clock() < next) return publish(hours);
    const controller = active = new AbortController();
    const time = now(), boundary = nextMinute(time);
    const timeout = setTimeout(() => controller.abort(), open(hours, boundary) ? 2500 : Math.min(2500, boundary - time));
    let retry = 0;
    try {
      next = clock() + 1000;
      const response = await fetcher(endpoint.href, {signal: controller.signal, redirect:'error',
        cache:'no-store', headers:{accept:'application/json'}});
      if (!response.ok) {
        const wait = response.headers.get('retry-after');
        if (wait) retry = /^\d+$/.test(wait) ? Number(wait)*1000 : Date.parse(wait) - now() || 0;
        if (response.status === 429) retry = Math.max(1000, retry);
        await response.body?.cancel();
        throw Error('Provider unavailable');
      }
      const point = read(await limitedText(response), now());
      const fix = {lat:point.latitude, lng:point.longitude, recorded:Date.parse(point.source_recorded_at)};
      if (controller.signal.aborted) return;
      const current = check();
      if (!current) return;
      const received = now();
      if (acceptable(previous, fix, received, current)) {
        const journeys = {};
        for (const map of maps) {
          try {
            if (!planners.has(map.id)) planners.set(map.id, planner(map));
            const journey = planners.get(map.id)(point, received);
            if (journey) journeys[map.id] = journey;
          } catch { planners.delete(map.id); }
        }
        if (maps.length) {
          fix.journeys = journeys;
          fix.defaultVersion = maps[0].id;
        }
        previous = fix;
        delayed = undefined;
      } else if (received - fix.recorded >= freshness && open(current, fix.recorded) &&
                 fix.recorded >= (previous?.recorded ?? delayed?.recorded ?? 0)) {
        // Only the time is useful when a parked tracker keeps repeating an old fix.
        delayed = { recorded:fix.recorded, expires:received + 4000 };
      }
      failures = 0;
    } catch {
      next = Math.max(next, clock() + Math.max(retry, 1000 * 2 ** Math.min(failures++, 5)));
    } finally {
      clearTimeout(timeout);
      active = undefined;
    }
    const current = check();
    if (current) publish(current);
  }
  function run() {
    if (!viewers.size) return;
    void tick();
    // Check at closing even during an in-flight request or rate-limit cooldown.
    const delay = Math.min(1000, nextMinute(now()) - now(), next > clock() ? Math.ceil(next - clock()) : 1000);
    if (viewers.size) timer = setTimeout(run, Math.max(1, delay));
  }
  function subscribe(send) {
    viewers.add(send);
    if (automatic && viewers.size === 1) run();
    return () => {
      viewers.delete(send);
      if (!viewers.size) {
        clearTimeout(timer);
        reset();
      }
    };
  }
  return {subscribe, tick};
}

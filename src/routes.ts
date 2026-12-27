import { distance, location, type Location, type Rider } from './model.js';

type Stop = { type: 'pickup' | 'dropoff'; order_id: string; position: Location };

export function routesFor(rider: Rider) {
  const accepted = rider.slots.filter((slot) => !slot.expiresAt);
  const ids = new Set(accepted.map((slot) => slot.routeId));
  return Array.from(ids, (route_id) => {
    const jobs = accepted.filter((slot) => slot.routeId === route_id);
    const pickups: Stop[] = jobs
      .filter((s) => !s.pickedUp)
      .map((s) => ({ type: 'pickup', order_id: s.orderId, position: s.pickup }));
    const drops: Stop[] = jobs.map((s) => ({
      type: 'dropoff',
      order_id: s.orderId,
      position: s.dropoff
    }));
    let from = location(rider.position);
    let metres = 0;
    let handling = 0;
    const stops = [];
    for (const group of [pickups, drops]) {
      while (group.length) {
        group.sort((a, b) => distance(from, a.position) - distance(from, b.position));
        const stop = group.shift()!;
        const leg = distance(from, stop.position);
        metres += leg;
        // 22 km/h with a 25% allowance for roads that do not follow a straight line.
        stops.push({ ...stop, eta_seconds: Math.ceil((metres * 1.25) / (22000 / 3600)) + handling });
        handling += stop.type === 'pickup' ? 60 : 30;
        from = stop.position;
      }
    }
    return { route_id, stops, distance_m: Math.round(metres) };
  });
}

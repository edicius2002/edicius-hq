import type { FareOffer } from '@/shared/api/fares';

/**
 * Following one flight through the archive, rather than following the cheapest
 * fare on the route.
 *
 * The cheapest-fare line answers "is this route cheaper than it was", and it
 * can move for a reason that has nothing to do with price: a carrier adds a
 * red-eye and the line drops without a single fare changing. Watching flights
 * individually separates the two, and it is the only way to answer the
 * question the watchlist is actually for — *this* departure, on *this*
 * carrier, at *this* hour, has it moved.
 *
 * Identity is `airline + flight number + departure time + arrival time`.
 * Verified against real snapshots on 2026-08-18: 25 of 33 flights kept the
 * first three across a whole day, and every one that did not had genuinely
 * rotated off the board.
 *
 * The arrival is there because the first three name the *first leg*, not the
 * itinerary. A LIM-MAD board captured on 2026-08-19 offers AV 50 to Bogota
 * twice, once continuing on AV 182 and once on AV 10, arriving five hours
 * apart at different prices; without the arrival those two collapse into one
 * row whose price history alternates between two different journeys. A
 * schedule change to the arrival now reads as a new flight, which is the same
 * trade the departure already made and the lesser of the two errors.
 */

/** How a flight is recognised from one observation to the next. */
export function flightKey(offer: FareOffer): string {
  return `${offer.airline}|${offer.flightNumber ?? ''}|${offer.departureAt}|${offer.arrivalAt ?? ''}`;
}

/**
 * Percentage change from one price to another, or null when there is nothing
 * to compare against.
 *
 * Null rather than zero: "did not move" and "has only been seen once" are
 * different facts, and rendering both as 0% would claim a stability nobody
 * observed.
 */
export function variation(from: number | null, to: number): number | null {
  if (from === null || !Number.isFinite(from) || from <= 0) return null;
  return ((to - from) / from) * 100;
}

export function stopsLabel(transfers: number): string {
  if (transfers <= 0) return 'Direct';
  return `${transfers} stop${transfers === 1 ? '' : 's'}`;
}

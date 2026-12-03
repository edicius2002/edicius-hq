import { useArchivePolling } from './archiveQueryOptions';
import { useQuery } from '@tanstack/react-query';

import type { FareRoute } from '@/features/airfare/data/fareRoutes';
import { fareCalendarOptions } from '../data/fareQueryOptions';

/**
 * The whole booking horizon for one city pair, as last collected.
 *
 * Keyed by the pair alone and not by the watched month, because a curve is not
 * a month's: it prices every departure date out to the horizon at once, so two
 * watches on the same pair in different months read the same row and should
 * share the one cached copy rather than fetch it twice.
 *
 * Shares the archive refresh policy so scheduled collections and transient
 * request failures do not leave this tab waiting for a manual reload.
 */
export function useFareCalendar(route: Pick<FareRoute, 'origin' | 'destination'> | null) {
  return useQuery({
    ...fareCalendarOptions(route?.origin ?? '', route?.destination ?? ''),
    ...useArchivePolling(),
    enabled: route !== null,
  });
}

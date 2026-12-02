import type { FareSnapshot } from '@/shared/api/fares';

export type StopFilter = 'All' | 'Direct' | 'Steps';

export function matchesStops(transfers: number, filter: StopFilter): boolean {
  return filter === 'All' || (filter === 'Direct' ? transfers === 0 : transfers > 0);
}

export function filterBoards(boards: FareSnapshot[], filter: StopFilter): FareSnapshot[] {
  if (filter === 'All') return boards;
  return boards.map((board) => ({
    ...board,
    offers: board.offers.filter(({ transfers }) => matchesStops(transfers, filter)),
  }));
}

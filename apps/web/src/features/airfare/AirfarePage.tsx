import { useEffect, useMemo, useRef, useState } from 'react';

import {
  monthOf,
  openingMonth,
  readingMonth,
  routeId,
  type FareRoute,
} from '@/features/airfare/data/fareRoutes';
import { useAirports } from '@/features/airfare/hooks/useAirports';
import { useFareCalendar } from '@/features/airfare/hooks/useFareCalendar';
import { useFareProjections } from '@/features/airfare/hooks/useFareProjections';
import { useFarePreload } from '@/features/airfare/hooks/useFarePreload';
import { useFareRoutes } from '@/features/airfare/hooks/useFareRoutes';
import { useHorizonCollection } from '@/features/airfare/hooks/useHorizonCollection';
import { useRouteCollection } from '@/features/airfare/hooks/useRouteCollection';
import { useRouteView } from '@/features/airfare/hooks/useRouteView';
import { bucketKey, periodBounds, type Granularity } from '@/features/airfare/lib/buckets';
import { airportPoint, legKey, pairKey, routeGeometries } from '@/features/airfare/lib/geo';
import {
  flightPoints,
  scatterWindow,
  type ScatterPoint,
} from '@/features/airfare/lib/flightScatter';
import { filterBoards, matchesStops, type StopFilter } from '@/features/airfare/lib/stopFilter';
import { routeColour } from '@/features/airfare/lib/palette';
import {
  cheapestDeparture,
  monthInsights,
  snapshotsFor,
  snapshotsForMonths,
} from '@/features/airfare/lib/series';
import { AnalysisPanel, ANALYSIS_PANEL_ID } from '@/features/airfare/ui/AnalysisPanel';
import { RouteDetail } from '@/features/airfare/ui/RouteDetail';
import { RouteList } from '@/features/airfare/ui/RouteList';
import { RouteMap, type Projection } from '@/features/airfare/ui/RouteMap';
import type { Airport, FareSnapshot } from '@/shared/api/fares';
import { Panel } from '@/shared/ui/Panel';
import { SaveStatus } from '@/shared/ui/SaveStatus';

import styles from './ui/AirfarePage.module.css';

// A shared empty map rather than `new Map()` inline: a fresh object every
// render would make `useMemo` recompute the whole geometry set on every keypress
// elsewhere on the page.
const EMPTY_AIRPORTS = new Map<string, Airport>();

/** Same reason as `EMPTY_AIRPORTS`: one identity for "this route watches nothing". */
const EMPTY_MONTHS: readonly string[] = [];
const EMPTY_VIA_SEQUENCES: string[][] = [];
const EMPTY_FARE_SNAPSHOTS: FareSnapshot[] = [];

/** Today as a calendar date, in the reader's own zone — which is when they fly. */
function todayIso(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function AirfarePage() {
  const [today, setToday] = useState(todayIso);
  useEffect(() => {
    let timer: number;
    function refreshDay() {
      window.clearTimeout(timer);
      const nextMidnight = new Date();
      nextMidnight.setHours(24, 0, 0, 0);
      setToday(todayIso());
      timer = window.setTimeout(refreshDay, nextMidnight.getTime() - Date.now());
    }
    refreshDay();
    document.addEventListener('visibilitychange', refreshDay);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshDay);
    };
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /* The editor follows the selected watch; changing or clearing it discards the draft. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [projection, setProjection] = useState<Projection>('globe');
  const [pinnedFlight, setPinnedFlight] = useState<ScatterPoint | null>(null);
  const [stopFilter, setStopFilter] = useState<StopFilter>('All');
  const byStops = stopFilter !== 'All';

  const watchlist = useFareRoutes();
  useFarePreload(watchlist.routes, today, selectedId);
  // Manual requests are the only collection state this page presents. The Pi's
  // scheduled pass runs independently and adds no operational chrome here.
  const rowCollection = useRouteCollection();
  /* Pi-scheduled collection has no browser-triggered horizon pass. */
  const horizon = useHorizonCollection();

  /*
   * Which way each pair's arc flows, and which watch collected most recently.
   *
   * A pair watched both ways draws one arc — `a-pair-draws-one-arc` — so the
   * direction its dashes run in is the one thing left to say which of the two
   * legs was last looked at. `flow-follows-the-last-collected`: the arc runs
   * the way of the leg whose collection finished most recently, and where no
   * collection has finished this session it runs the way of whichever watch
   * sits higher in the watchlist, which is an order the reader owns.
   *
   * **This is the second thing that points an arc, not the first.** The open
   * route points its own arc — `the-open-watch-leads-its-arc` — so what is
   * recorded here decides every arc the reader does not have open, which is
   * every arc but one. The two never contend for the same line: the open arc
   * takes the selection, the rest take this.
   *
   * **This is the live signal, and it costs nothing.** The page cannot ask the
   * archive when each leg was last collected: `/api/fares/history` answers one
   * city pair at a time and is fetched for the open route alone, so learning
   * this from the server would be one request per watched route on every page
   * load, to move a dash pattern. What the page *does* already know is the
   * exact moment a pass it started came to an end — both collection hooks poll
   * their pass to completion and drop the route from `collecting` when it
   * stops — and that is the only moment in a session when a leg's fares
   * genuinely become newer than the other leg's. So the direction is read off
   * the passes this tab watched, in memory, with no refresh and no extra call.
   *
   * What it therefore does not survive is a reload: a fresh page has watched
   * no passes and every arc goes back to watchlist order. That is honest
   * rather than cheap — after a reload nothing in this tab has seen a leg
   * collected, and pretending otherwise would need the per-route figures this
   * paragraph declines to fetch.
   */
  const [flow, setFlow] = useState<{ legs: Map<string, string>; freshest: string | null }>(() => ({
    legs: new Map<string, string>(),
    freshest: null,
  }));
  /*
   * Which routes were mid-pass on the last run of the effect below.
   *
   * A ref rather than state, because it exists only to be compared against —
   * a route that was in `collecting` and is not any more is a pass that ended,
   * whichever way it ended. Holding it as state would re-render the page every
   * time a pass started as well, for a value nothing draws.
   *
   * A failed pass counts. It is still the leg the reader most recently asked
   * about, the arc still points at what they were looking at, and a direction
   * that only moved on success would leave a refusal looking like nothing had
   * happened at all.
   */
  const passing = useRef<readonly string[]>([]);
  useEffect(() => {
    const running = new Set([...rowCollection.collecting, ...horizon.collecting]);
    const ended = passing.current.filter((id) => !running.has(id));
    passing.current = [...running];
    if (ended.length === 0) return;
    setFlow((current) => {
      const legs = new Map(current.legs);
      let freshest = current.freshest;
      for (const id of ended) {
        // A route removed while its pass was still running has no direction to
        // record and no arc left to point: it is simply skipped, and the pair
        // falls back to whatever its remaining watch says.
        const route = watchlist.routes.find((watched) => {
          const watchedId = routeId(watched);
          return id === watchedId || id.startsWith(watchedId + '|');
        });
        if (!route) continue;
        legs.set(pairKey(route.origin, route.destination), legKey(route.origin, route.destination));
        freshest = routeId(route);
      }
      return { legs, freshest };
    });
  }, [horizon.collecting, rowCollection.collecting, watchlist.routes]);

  const selected: FareRoute | null =
    watchlist.routes.find((route) => routeId(route) === selectedId) ?? null;
  const selectedKey = selected ? routeId(selected) : null;

  /*
   * The watch loaded into the editor, looked up rather than held.
   *
   * Held as an id and resolved against the current document, so an edit made in
   * another tab — or a route removed under it — leaves the form with nothing to
   * edit rather than with a stale copy of something that has changed.
   */
  const editing: FareRoute | null =
    editingId === null
      ? null
      : (watchlist.routes.find((route) => routeId(route) === editingId) ?? null);

  /*
   * How this route was last read: its period, its place in the archive, and its
   * zoom.
   *
   * Keep these controls per route so switching back restores its last reading.
   *
   * The month goes down with the key because it is what a route that has never
   * been opened is read as — `a-watch-opens-on-its-own-month`. A watch holds
   * several months now, so the opening one is the earliest that has not
   * departed rather than simply the one it is watched for. It is the seed for a
   * reading that does not exist yet and nothing else: a route the reader has
   * already opened a month on is handed back that month.
   */
  const {
    view: routeView,
    openOn,
    openMonthOf,
    followMonth,
    setMonth,
    setGranularity,
    setAnchor,
    setViewport,
  } = useRouteView(selectedKey, selected ? openingMonth(selected, today) : null);
  const granularity = routeView.granularity;

  /*
   * The month actually being read.
   *
   * Resolved here rather than corrected inside the record: the reader can drop
   * the very month their tab is on, and `readingMonth` answers with the opening
   * month the moment the held one stops being watched. Leaving the stale entry
   * in place is what makes re-adding that month put them back on the tab they
   * were on, and it costs nothing because it is only honoured while it is valid.
   */
  const activeMonth = selected ? readingMonth(selected, routeView.month, today) : null;

  const {
    primary: history,
    secondaryBoards,
    secondaryChecks,
    unavailableMonths,
    fetchedMonths,
  } = useFareProjections(selected, activeMonth);
  // Beside the archive rather than inside the panel that draws it: the two are
  // the same kind of thing — one route's data, fetched where the route is
  // chosen — and the panel stays a component that is handed everything it
  // draws. `useFareCalendar` records why it is not gated on the open view.
  const calendar = useFareCalendar(selected);

  /*
   * What this route is being read as: one of its months — 12.260.
   *
   * This was `readingPrefix`, which answered the month or the one day inside
   * it the reader had focused. A watch names no day now, so there is one
   * answer; `snapshotsFor` still narrows with `startsWith` because `YYYY-MM`
   * is a prefix of every departure key inside it — 12.112.
   */
  const reading = history.data?.month ?? activeMonth;

  /*
   * The months this watch is on, as a stable identity.
   *
   * A module constant for the empty case, for `EMPTY_AIRPORTS`' reason: a fresh
   * `[]` every render is a new dependency for two memos below and for the
   * ~900-circle memo inside chart B.
   *
   * **Every month, departed ones included.** `hasDeparted` gates collection and
   * the word on the row; the archive of a month that has gone is still worth
   * reading — `fareRoutes.hasDeparted` says so — and a frame walked back to it
   * must show the boards it collected rather than a curve for dates nobody can
   * book either.
   */
  const watchedMonths = useMemo(() => selected?.months ?? EMPTY_MONTHS, [selected]);

  const snapshots = useMemo(
    () =>
      selected && reading && history.data ? snapshotsFor(history.data.latestBoards, reading) : [],
    [history.data, selected, reading],
  );
  const allBoards = history.data?.currentBoards ?? EMPTY_FARE_SNAPSHOTS;
  const currentSnapshots = useMemo(
    () => filterBoards(allBoards, stopFilter),
    [allBoards, stopFilter],
  );
  const monthFlights = useMemo(
    () => (reading ? flightPoints(currentSnapshots, scatterWindow(reading, 'month')) : []),
    [currentSnapshots, reading],
  );
  const focusedFlight =
    pinnedFlight && matchesStops(pinnedFlight.transfers, stopFilter) ? pinnedFlight : null;
  const mapFlights = useMemo(
    () => (focusedFlight ? [focusedFlight] : monthFlights),
    [focusedFlight, monthFlights],
  );
  const viaSequences = useMemo(() => {
    const sequences = new Map<string, string[]>();
    for (const { transfers, viaPoints } of mapFlights) {
      if (transfers > 0 && Array.isArray(viaPoints) && viaPoints.length === transfers) {
        sequences.set(viaPoints.join('>'), viaPoints);
      }
    }
    return [...sequences.values()];
  }, [mapFlights]);
  // Keep the month's airport lookup warm as the filter changes. A pinned flight
  // from a neighbouring month can contribute additional airports.
  const monthSequences = history.data?.viaSequences ?? EMPTY_VIA_SEQUENCES;
  const viaCodes = useMemo(
    () => [...new Set([...monthSequences.flat(), ...viaSequences.flat()])].sort(),
    [monthSequences, viaSequences],
  );
  const airports = useAirports(viaCodes);

  /*
   * The same archive narrowed to the whole watch, for chart B.
   *
   * Two widths where there was one, because the two charts stopped asking the
   * same question: chart A is one month's price over time and keeps `snapshots`
   * above, chart B is every watched month's departures and takes this.
   *
   * The server normally already bounds this to watched months. The defensive
   * client filter keeps an obsolete cache or malformed response from drawing a
   * dropped month under the current route.
   */
  const watchedSnapshots = useMemo(
    () =>
      filterBoards(
        snapshotsForMonths(
          [...(history.data?.currentBoards ?? EMPTY_FARE_SNAPSHOTS), ...secondaryBoards],
          watchedMonths,
        ),
        stopFilter,
      ),
    [history.data, secondaryBoards, watchedMonths, stopFilter],
  );
  const confirmedEmptyDates = useMemo(
    () =>
      [...(history.data?.departureChecks ?? []), ...(secondaryChecks ?? [])]
        .filter(
          (check) =>
            check.outcome === 'no-offers' && watchedMonths.includes(monthOf(check.flightDate)),
        )
        .map((check) => check.flightDate),
    [history.data, secondaryChecks, watchedMonths],
  );
  const collectedMonths = useMemo(
    () =>
      new Set([
        ...watchedSnapshots.map((snapshot) => monthOf(snapshot.flightDate)),
        ...confirmedEmptyDates.map(monthOf),
      ]),
    [watchedSnapshots, confirmedEmptyDates],
  );

  /*
   * A period belongs to the month of its first day. Chart B may anchor a week
   * on Tuesday's first saved board, so slicing the anchor itself would call a
   * 29 March to 4 April week "April" if its first board were on 1 April.
   * Follow only a watched month with a saved board and a loaded projection:
   * the curve can lead the frame beyond the archive, and a pending secondary
   * request has not yet told us whether that month was collected.
   */
  const followAnchorMonth = (anchor: string | null, period: Granularity) => {
    if (anchor === null) return;
    const frameMonth = monthOf(periodBounds(bucketKey(anchor, period), period).from);
    if (
      watchedMonths.includes(frameMonth) &&
      !unavailableMonths.includes(frameMonth) &&
      collectedMonths.has(frameMonth)
    ) {
      followMonth(frameMonth);
    }
  };
  const allLatest = useMemo(() => cheapestDeparture(allBoards), [allBoards]);
  const allInsights = useMemo(() => monthInsights(allBoards, allLatest), [allBoards, allLatest]);
  const allUsual = allInsights?.typical ?? null;
  const reference = useMemo(() => {
    return allUsual !== null && reading ? { value: allUsual, month: reading } : null;
  }, [allUsual, reading]);

  // The detail panel says "Cheapest now", so its candidate boards must be
  // confirmed current. The price-history chart still reads `snapshots`.
  const latest = useMemo(
    () => (byStops ? cheapestDeparture(currentSnapshots) : allLatest),
    [byStops, currentSnapshots, allLatest],
  );
  const health = history.data?.health ?? null;
  const stopRoutes = useMemo(() => {
    /*
     * `a-month-dedupes-its-via-points`: a board can collect the same
     * itinerary on many days, but the map is an explanation of the month's
     * possible shapes, not a stack of identical evidence. One ordered stop
     * sequence therefore earns one coloured route.
     */
    if (!selected || !activeMonth || !airports.data) return [];
    const data = airports.data;
    const endpoints = [data.get(selected.origin), data.get(selected.destination)];
    if (endpoints.some((airport) => !airport)) return [];
    return viaSequences.flatMap((via, index) => {
      if (via.length === 0) return [];
      const stops = via.map((code) => data.get(code));
      if (stops.some((airport) => !airport)) return [];
      return [
        {
          id: `${selectedKey}:${via.join('>')}`,
          points: [endpoints[0], ...stops, endpoints[1]]
            .filter((airport): airport is Airport => airport !== undefined)
            .map(airportPoint),
          viaPoints: via,
          colour: routeColour(watchlist.routes.length + index + 1),
        },
      ];
    });
  }, [activeMonth, airports.data, selected, selectedKey, viaSequences, watchlist.routes.length]);

  /*
   * The arcs, pointed by the open route first and by the last collection after.
   *
   * `selectedKey` names the route this page actually shows — the one the
   * detail panel describes, the watchlist marks and the map thickens. It stays
   * null until the reader opens a route.
   *
   * The selection reaches `lib/geo` rather than `RouteMap` because direction is
   * a property of the geometry here: the keyframes always travel towards the
   * path's end, so the only way to turn an arc round is to swap its `from` and
   * its `to`, and that is done where the arc is built.
   */
  const geometries = useMemo(
    () =>
      routeGeometries(
        watchlist.routes.map((route) => ({
          id: routeId(route),
          origin: route.origin,
          destination: route.destination,
        })),
        airports.data ?? EMPTY_AIRPORTS,
        flow.legs,
        selectedKey,
      ),
    [watchlist.routes, airports.data, flow.legs, selectedKey],
  );

  /*
   * How many watched routes have no arc, counted in watches rather than arcs.
   *
   * `geometries.length` was the count before `a-pair-draws-one-arc`, and it
   * cannot be any more: one arc can now stand for two watches, so subtracting
   * arcs from routes would report a route "not drawn yet" the moment a return
   * leg was added — a note about missing coordinates raised by a route whose
   * coordinates are on screen.
   */
  const undrawn =
    watchlist.routes.length - geometries.reduce((total, arc) => total + arc.watches.length, 0);

  /*
   * A colour per route, by its place in the watchlist.
   *
   * Colour follows the watch so the selected line and endpoint keep a stable
   * identity as the reader switches routes. How a fare sits against its usual
   * price is the detail panel's job.
   *
   * Built from the watchlist rather than from the drawn geometries, so a route
   * whose coordinates have not arrived yet still holds its slot and the arcs
   * do not renumber when one of them appears.
   *
   * Still one colour per **watch**, and an arc still draws only one of them —
   * its first in watchlist order, `colour-holds-the-first-watch`. So on a pair
   * watched both ways the second row's colour is in this map and on no line,
   * which is what a single arc standing for two watches costs. The row still
   * carries it, which is where a watch is a thing you can count.
   */
  const colours = useMemo(() => {
    const map = new Map<string, string>();
    watchlist.routes.forEach((route, index) => map.set(routeId(route), routeColour(index)));
    return map;
  }, [watchlist.routes]);

  /*
   * The departure chart needs the origin airport's country to link to the
   * airline's booking storefront.
   *
   * Memoised because the chart depends on its identity: it is a dependency of
   * the memo that builds ~899 `<circle>` elements, and a fresh literal each
   * render would rebuild all of them on every pointer move.
   *
   * Null until both are known, which draws no links rather than links into a
   * storefront picked by guesswork.
   */
  const leg = useMemo(
    () =>
      selected === null
        ? null
        : {
            origin: selected.origin,
            destination: selected.destination,
            originCountry: airports.data?.get(selected.origin)?.country ?? null,
          },
    [selected, airports.data],
  );

  // Chart navigation must not redraw the globe when its inputs are unchanged.
  const flightFocus = focusedFlight
    ? focusedFlight.transfers === 0
      ? 'direct'
      : 'connection'
    : null;
  const showDirect = mapFlights.some((flight) => flight.transfers === 0);
  const map = useMemo(
    () => (
      <RouteMap
        error={airports.isError}
        routes={geometries}
        stopRoutes={stopRoutes}
        flightFocus={flightFocus}
        showDirect={showDirect}
        stopFilter={stopFilter}
        selectedId={selectedKey}
        onSelect={(id) => {
          if (id === null) return;
          setSelectedId(id);
          setEditingId(id);
        }}
        colours={colours}
        projection={projection}
        onProjectionChange={setProjection}
      />
    ),
    [
      geometries,
      stopRoutes,
      flightFocus,
      showDirect,
      stopFilter,
      selectedKey,
      colours,
      projection,
      airports.isError,
    ],
  );

  return (
    <section className={styles.page} aria-label="Airfare">
      <div className={styles.top}>
        <Panel className={styles.mapPanel}>
          {map}
          {flightFocus === 'connection' && stopRoutes.length === 0 && !airports.isFetching && (
            <p className={styles.note} role="status">
              Stop locations unavailable for this flight.
            </p>
          )}
          {undrawn > 0 ? (
            <p className={styles.note}>
              {undrawn} route{undrawn === 1 ? '' : 's'} not drawn yet — coordinates arrive with a
              route&rsquo;s first collection.
            </p>
          ) : null}
        </Panel>

        <Panel
          className={styles.routesPanel}
          onClick={(event) => {
            if (event.target !== event.currentTarget) return;
            setSelectedId(null);
            setEditingId(null);
          }}
        >
          {(watchlist.saveState === 'failed' || watchlist.saveState === 'blocked') && (
            <SaveStatus state={watchlist.saveState} onRetry={watchlist.retrySave} />
          )}
          <RouteList
            /*
              Placeholder rows only while there are no rows to show: a
              background refetch of a watchlist already on screen keeps its
              rows rather than flashing the skeleton over them.
            */
            loading={watchlist.isFetching && !watchlist.isError && watchlist.routes.length === 0}
            error={watchlist.isError}
            routes={watchlist.routes}
            colours={colours}
            selectedId={selectedKey}
            today={today}
            activeMonth={activeMonth}
            editing={editing}
            collecting={rowCollection.collecting}
            progress={rowCollection.progress}
            notices={rowCollection.notices}
            onCollect={rowCollection.collect}
            onSelect={(id) => {
              setSelectedId(id);
              setEditingId(id);
            }}
            onOpenMonth={(id, month) => {
              setSelectedId(id);
              setEditingId(id);
              // Named with its route: `setMonth` writes to the route open when
              // this render ran, which is the one being left when the tab is
              // on another row.
              openMonthOf(id, month);
            }}
            onClearEditing={() => {
              setEditingId(null);
              setSelectedId(null);
            }}
            onSave={(id, next) => {
              const before = watchlist.routes.find((route) => routeId(route) === id);
              void watchlist.update(id, next);
              // A changed pair is a changed id, so everything keyed by the old
              // one is now keyed to a row that no longer exists — the same
              // argument `onRemove` makes below, sharpened: a stale line would
              // reappear under whichever route next takes that pair.
              const nextId = routeId(next);
              if (nextId !== id) {
                rowCollection.forget(id);
                horizon.forget(id);
                if (selectedId === id) setSelectedId(nextId);
                setEditingId(nextId);
                // The new id has no record, so the departure chart is seeded by
                // `openingView` and lands on the opening month by itself.
                return;
              }

              /*
               * The months changed under a route that kept its id, so the
               * departure chart goes back to the month it would open on —
               * `a-month-edit-reopens-the-chart`.
               *
               * Nothing used to move it. The record is keyed by route id and the
               * id did not change, so the tab stayed where it was and the frame
               * stayed where it had been walked to — which after adding a month
               * is a reader looking at December wondering where the month they
               * just added went. `readingMonth` only rescued the case where the
               * held month stopped being watched at all.
               *
               * `openOn` rather than `setMonth`, because the tab and the frame
               * are the same record and not the same value: a reader on the
               * first month's tab can have the frame months away, and
               * `setMonth` would see the month it already holds and do nothing.
               *
               * Only when the months actually differ. A Save that changed
               * nothing writes nothing — `editRoute` hands back the same
               * document — and moving the chart for it would be the page
               * reacting to a press that meant "leave this as it is".
               */
              const changed =
                before === undefined ||
                before.months.length !== next.months.length ||
                before.months.some((month, at) => month !== next.months[at]);
              if (changed) openOn(openingMonth(next, today));
            }}
            onRemove={(id) => {
              if (id === editingId) setEditingId(null);
              if (id === selectedId) setSelectedId(null);
              // Transient request state goes with the row. Route ids are
              // content rather than handles, so removing one must forget it.
              rowCollection.forget(id);
              horizon.forget(id);
              void watchlist.remove(id);
            }}
            /* Adding edits only the owner watch document; the Pi timer collects it. */
            onAdd={(route) => {
              void watchlist.add(route);
            }}
            onMove={(from, to) => void watchlist.move(from, to)}
          />
          <section aria-label="Flight details">
            <RouteDetail
              route={selected}
              latest={latest}
              insights={allInsights}
              health={health}
              /* A pending archive is not an empty one; keep the detail's loading copy honest. */
              loading={history.isPending}
            />
          </section>
        </Panel>

        <Panel
          id={ANALYSIS_PANEL_ID}
          className={styles.analysisPanel}
          aria-busy={history.isPreviousData && history.isFetching}
        >
          <AnalysisPanel
            stopFilter={stopFilter}
            onStopFilterChange={setStopFilter}
            onPinnedFlightChange={setPinnedFlight}
            detailExpired={history.data?.retention?.detailExpired ?? false}
            updatingMonth={history.isPreviousData && history.isFetching ? activeMonth : null}
            unavailableMonths={unavailableMonths}
            historyLoading={selected !== null && history.isPending}
            historyError={history.error}
            historyAvailable={history.data !== undefined}
            route={selected}
            month={reading}
            watchedMonths={watchedMonths}
            fetchedMonths={fetchedMonths}
            onMonthChange={setMonth}
            monthSnapshots={snapshots}
            watchedSnapshots={watchedSnapshots}
            confirmedEmptyDates={confirmedEmptyDates}
            baseline={[]}
            priceDays={history.data?.priceDays}
            providerDays={history.data?.providerDays}
            unsoldDays={history.data?.unsoldDays}
            curve={byStops ? null : (calendar.data?.horizon ?? null)}
            /*
            `isPending` is false on a failed query, so passing it alone left a
            500 from `/api/fares/calendar` rendering as "no booking horizon
            collected for this route yet" — a fault at our end reported as a
            fact about the route's fares. Both halves of the query's state now
            travel, and the chart has three branches rather than two — 12.237.
          */
            curveLoading={!byStops && calendar.isPending}
            curveError={byStops ? null : calendar.error}
            reference={reference}
            granularity={granularity}
            onGranularityChange={(next) => {
              setGranularity(next);
              followAnchorMonth(routeView.anchor, next);
            }}
            anchor={routeView.anchor}
            onAnchorChange={(next) => {
              setAnchor(next);
              followAnchorMonth(next, granularity);
            }}
            viewport={routeView.viewport}
            onViewportChange={setViewport}
            /*
            And the leg, which chart B needs for one thing: which of its marks
            can be reached at their own airline, and where the flight number in
            the line under the plot links to.
          */
            leg={leg}
          />
        </Panel>
      </div>

      {rowCollection.notices.length > 0 ? (
        <div className={styles.collectAnnouncements} data-testid="collect-announcements">
          {rowCollection.notices.map((notice) => (
            <div
              key={notice.id}
              role={notice.kind === 'error' ? 'alert' : 'status'}
              aria-atomic="true"
            >
              {notice.title} {notice.text} {notice.detail}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

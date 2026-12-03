import { useQueries } from '@tanstack/react-query';
import { airportLookup } from '../data/airportLookup';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';

import {
  DEFAULT_CURRENCY,
  formatFlightMonth,
  isAirportCode,
  monthOf,
  normalizeCode,
  routeId,
  routeLabel,
  type FareRoute,
} from '@/features/airfare/data/fareRoutes';
import {
  beyondHorizon,
  departureMonths,
  shortMonth,
  refusalText,
} from '@/features/airfare/lib/monthChips';
import { useFareCalendar } from '@/features/airfare/hooks/useFareCalendar';
import { AirportField } from '@/features/airfare/ui/AirportField';
import { Skeleton } from '@/shared/ui/Skeleton';
import { Button } from '@/shared/ui/Button';

import styles from './RouteEditor.module.css';

type RouteEditorProps = {
  loadingRoutes?: boolean;
  /** Today, `YYYY-MM-DD`. Passed in rather than read, so tests do not drift. */
  today: string;
  /** The watch loaded into the form, or null while it is adding. */
  editing: FareRoute | null;
  /** Every pair already watched, as ids, so a collision is named rather than swallowed. */
  watched: readonly string[];
  onAdd: (route: FareRoute) => void;
  onSave: (id: string, route: FareRoute) => void;
  onCancel: () => void;
};

type AirportCheck = { field: 'origin' | 'destination'; code: string };

function AirportVerification({
  checks,
  onComplete,
}: {
  checks: AirportCheck[];
  onComplete: (missing?: AirportCheck) => void;
}) {
  const results = useQueries({ queries: checks.map(({ code }) => airportLookup(code)) });
  // A submitted code needs a fresh catalogue answer even if suggestions are cached.
  const answers = results.map((result) => (result.isStale ? undefined : result.data));
  const missing = checks.find(({ code }, index) => {
    const data = answers[index];
    return data !== undefined && !data.matches.some((match) => match.code === code);
  });
  const ready = missing !== undefined || answers.every((answer) => answer !== undefined);
  const complete = useEffectEvent(onComplete);
  const delivered = useRef(false);
  useEffect(() => {
    if (ready && !delivered.current) {
      delivered.current = true;
      complete(missing);
    }
  }, [ready, missing]);
  return <Skeleton width={64} height={12} />;
}

export function RouteEditor({
  loadingRoutes = false,
  today,
  editing,
  watched,
  onAdd,
  onSave,
  onCancel,
}: RouteEditorProps) {
  const adding = editing === null;

  const [origin, setOrigin] = useState(editing?.origin ?? '');
  const [destination, setDestination] = useState(editing?.destination ?? '');
  const [months, setMonths] = useState<string[]>(() => (editing ? [...editing.months] : []));
  const [error, setError] = useState<string | null>(null);

  const selected = useRef({ origin: '', destination: '' });
  const [checks, setChecks] = useState<AirportCheck[] | null>(null);

  function draftChanged() {
    setChecks(null);
    setError(null);
  }

  function changeAirport(field: 'origin' | 'destination', code: string, picked = false) {
    draftChanged();
    selected.current[field] = picked ? code : '';
    if (field === 'origin') setOrigin(code);
    else setDestination(code);
  }

  const thisMonth = monthOf(today);
  const pair = { origin: normalizeCode(origin), destination: normalizeCode(destination) };
  const calendarPair =
    isAirportCode(pair.origin) &&
    isAirportCode(pair.destination) &&
    pair.origin !== pair.destination
      ? pair
      : null;
  const calendar = useFareCalendar(calendarPair);
  const calendarLoading = calendarPair !== null && calendar.data === undefined;
  const available = departureMonths(today, calendar.data?.horizon);
  const years = [...new Set(available.map((month) => month.slice(0, 4)))].join('/');
  const unavailableSelection = months.filter((month) => !available.includes(month));
  const nextId = routeId(pair);
  const editingId = editing ? routeId(editing) : null;
  const pairChanged = editing !== null && nextId !== editingId;
  const monthsChanged =
    editing !== null &&
    (months.length !== editing.months.length ||
      months.some((month) => !editing.months.includes(month)));
  const changed = pairChanged || monthsChanged;

  function toggle(month: string) {
    setMonths((held) =>
      held.includes(month)
        ? held.filter((candidate) => candidate !== month)
        : [...held, month].sort(),
    );
    draftChanged();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (loadingRoutes || checks !== null || (editing && !changed)) return;

    if (!isAirportCode(origin) || !isAirportCode(destination)) {
      setError('Origin and destination must be three-letter IATA codes.');
      return;
    }
    if (normalizeCode(origin) === normalizeCode(destination)) {
      setError('Origin and destination are the same airport.');
      return;
    }
    /*
     * A pair already watched. Refused here rather than left to the transitions,
     * which answer it by merging — merging is the right answer to give, and it
     * is the wrong thing to do to a reader without asking, because the row they
     * were editing disappears into another one.
     */
    if (nextId !== editingId && watched.includes(nextId)) {
      setError(
        adding
          ? `${routeLabel(pair)} is already watched. Select it to add months.`
          : `${routeLabel(pair)} is already watched. Add its months to that route instead.`,
      );
      return;
    }
    if (months.length === 0) {
      setError('Pick at least one departure month.');
      return;
    }

    const gone = months.filter((month) => month < thisMonth);
    if (gone.length === months.length) {
      setError(gone.length === 1 ? 'That month has gone.' : 'Those months have gone.');
      return;
    }
    /*
     * A month behind this one has no collectable departure left in it. Months
     * the watch **already held** are exempt: the calendar walks past a watched
     * month while the reader is not looking, and refusing the whole save for a
     * month they did not touch would make a route uneditable forever exactly
     * when they came to add the next one. A newly pressed past month is still
     * refused — the strip disables those cells, but a `disabled` attribute is
     * an affordance and not a guarantee, because the year rolls at midnight.
     */
    const newlyGone = gone.filter((month) => !editing?.months.includes(month));
    if (newlyGone.length > 0) {
      setError('That month has gone.');
      return;
    }
    /*
     * Refused here rather than accepted and dropped later — 12.264. A month
     * past the horizon is not a route that collects slowly, it is one the
     * provider answers nothing about. The message names the last day that
     * works, because "too far" without a number leaves the reader guessing at a
     * bound they cannot see — 12.184 — and then names which months are past it,
     * because a strip of twelve gives them no way to tell.
     */
    const past = beyondHorizon(months, today);
    if (past.length > 0) {
      setError(
        `${refusalText('beyond-horizon', today)} ${past.map(formatFlightMonth).join(' and ')} ${
          past.length === 1 ? 'is' : 'are'
        } past it.`,
      );
      return;
    }

    if (unavailableSelection.some((month) => pairChanged || !editing?.months.includes(month))) {
      setError('Remove unavailable months before saving this route.');
      return;
    }

    setError(null);
    const fields = ['origin', 'destination'] as const;
    setChecks(
      fields
        .filter((field) => selected.current[field] !== pair[field])
        .map((field) => ({ field, code: pair[field] })),
    );
  }

  function finishVerification(missing?: AirportCheck) {
    setChecks(null);
    if (missing) {
      setError(
        `The ${missing.field} is not in the airport catalog. Choose an airport from the list.`,
      );
      return;
    }
    const next: FareRoute = {
      ...pair,
      months: [...months].sort(),
      currency: editing?.currency ?? DEFAULT_CURRENCY,
    };

    if (editing && editingId) {
      onSave(editingId, next);
      // Nothing is reset: the reader is still standing on that watch and the
      // fields still show it.
      setError(null);
      return;
    }

    onAdd(next);
    selected.current.destination = '';
    setDestination('');
    // A new route starts with no month selected, including after an add.
    setMonths([]);
    setError(null);
  }

  return (
    <form
      className={styles.form}
      onSubmit={submit}
      aria-label={editing ? `Edit the watch on ${routeLabel(editing)}` : 'Add a route to watch'}
    >
      <div className={styles.airports}>
        <AirportField
          id="airfare-origin"
          label="Origin"
          hideLabel
          placeholder="ORI"
          value={origin}
          onChange={(code, picked) => changeAirport('origin', code, picked)}
          align="left"
          layout="inline"
        />
        <AirportField
          id="airfare-destination"
          label="Destination"
          hideLabel
          placeholder="DES"
          value={destination}
          onChange={(code, picked) => changeAirport('destination', code, picked)}
          align="left"
          layout="inline"
        />

        <output className={styles.year} aria-label="Departure year">
          {years || '—'}
        </output>
      </div>
      <div className={styles.months} role="group" aria-label="Departing">
        {calendarLoading ? (
          <span role="status" aria-label="Loading departure months">
            <Skeleton width={120} height={24} />
          </span>
        ) : (
          available.map((month) => (
            <button
              key={month}
              type="button"
              className={`${styles.monthChip}${months.includes(month) ? ` ${styles.monthChipOn}` : ''}`}
              aria-label={formatFlightMonth(month)}
              aria-pressed={months.includes(month)}
              onClick={() => toggle(month)}
            >
              {shortMonth(month)}
            </button>
          ))
        )}
        {!calendarLoading && available.length === 0 && (
          <p className={styles.note}>No upcoming months with recorded fares.</p>
        )}
      </div>
      <Button
        type={editing && !changed ? 'button' : 'submit'}
        variant={editing && !changed ? 'secondary' : 'primary'}
        disabled={checks !== null || loadingRoutes}
        aria-label={checks !== null ? 'Checking airports' : undefined}
        size="small"
        className={styles.submit}
        onClick={editing && !changed ? onCancel : undefined}
      >
        {checks !== null ? (
          <AirportVerification checks={checks} onComplete={finishVerification} />
        ) : editing ? (
          changed ? (
            'Save changes'
          ) : (
            'Cancel'
          )
        ) : (
          'Add'
        )}
      </Button>
      {/*
        Warnings use a `status` region, so
        a screen reader is not interrupted by something the reader can act on at
        leisure — the `alert` node below stays reserved for what stops a save.
      */}
      <div className={styles.notes} role="status">
        {unavailableSelection.map((month) => (
          <button
            type="button"
            key={month}
            className={styles.removeMonth}
            onClick={() => toggle(month)}
          >
            Remove {formatFlightMonth(month)} (unavailable)
          </button>
        ))}
        {pairChanged ? (
          <p className={styles.note}>Saved fares stay with the original route.</p>
        ) : null}
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

import { useQueryClient } from '@tanstack/react-query';
import { airportLookup } from '../data/airportLookup';
import { useEffect, useRef, useState, type FormEvent } from 'react';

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
import { Button } from '@/shared/ui/Button';

import styles from './RouteEditor.module.css';

type RouteEditorProps = {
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

export function RouteEditor({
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

  const client = useQueryClient();
  const selected = useRef({ origin: '', destination: '' });
  const generation = useRef(0);
  const [checking, setChecking] = useState(false);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  function draftChanged() {
    generation.current++;
    setChecking(false);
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
  const calendar = useFareCalendar(
    isAirportCode(pair.origin) &&
      isAirportCode(pair.destination) &&
      pair.origin !== pair.destination
      ? pair
      : null,
  );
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

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (checking || (editing && !changed)) return;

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

    const attempt = ++generation.current;
    setChecking(true);
    setError(null);
    try {
      const fields = ['origin', 'destination'] as const;
      const valid = await Promise.all(
        fields.map(async (field) => {
          const code = pair[field];
          if (selected.current[field] === code) return true;
          const { matches } = await client.fetchQuery(airportLookup(code));
          return matches.some((match) => match.code === code);
        }),
      );
      if (generation.current !== attempt) return;
      const missing = fields.find((_, i) => !valid[i]);
      if (missing) {
        setError(`The ${missing} is not in the airport catalog. Choose an airport from the list.`);
        return;
      }
    } catch {
      if (generation.current === attempt)
        setError('Could not verify the airports. Please try again.');
      return;
    } finally {
      if (generation.current === attempt) setChecking(false);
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
      onSubmit={(event) => void submit(event)}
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
          align="right"
          layout="inline"
        />

        <output className={styles.year} aria-label="Departure year">
          {years || '—'}
        </output>
      </div>
      <Button
        type={editing && !changed ? 'button' : 'submit'}
        variant={editing && !changed ? 'secondary' : 'primary'}
        disabled={checking}
        size="small"
        className={styles.submit}
        onClick={editing && !changed ? onCancel : undefined}
      >
        {checking
          ? 'Checking airports...'
          : editing
            ? changed
              ? 'Save changes'
              : 'Cancel'
            : 'Add route'}
      </Button>
      <div className={styles.months} role="group" aria-label="Departing">
        {available.map((month) => (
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
        ))}
        {available.length === 0 && (
          <p className={styles.note}>No upcoming months with recorded fares.</p>
        )}
      </div>
      {/*
        Warnings use a `status` region, so
        a screen reader is not interrupted by something the reader can act on at
        leisure — the `alert` node below stays reserved for what stops a save.
      */}
      <div className={styles.notes} role="status">
        {calendar.isError && !calendar.data && (
          <p className={styles.note}>Calendar unavailable. Showing the collection window.</p>
        )}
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

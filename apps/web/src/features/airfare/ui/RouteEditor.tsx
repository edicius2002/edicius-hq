import { useQueryClient } from '@tanstack/react-query';
import { airportLookup } from '../data/airportLookup';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import {
  collectableYears,
  DEFAULT_CURRENCY,
  formatFlightMonth,
  isAirportCode,
  monthOf,
  nextMonth,
  normalizeCode,
  routeId,
  routeLabel,
  type FareRoute,
} from '@/features/airfare/data/fareRoutes';
import {
  beyondHorizon,
  monthChips,
  refusalText,
  staleText,
} from '@/features/airfare/lib/monthChips';
import { describeCost, passCost } from '@/features/airfare/lib/passCost';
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

/**
 * The fields that add a route **and edit one**, always on screen at the top of
 * the watchlist.
 *
 * **One row for the pair, year and submit action, then a strip for the months.**
 *
 * **The departure is a set of months, picked as twelve chips** — superseding
 * the month-and-year dropdown pair 12.262 introduced. A watch holds several
 * months now, and a dropdown that names one at a time can neither show a
 * reader which months they are watching nor let them change their mind about
 * one. Twelve cells, six across and two down, always visible: the strip is the
 * same in both modes and only what is pressed differs.
 *
 * **One form for adding and editing**, the way `PositionForm` is one form for
 * both — `const adding = editing === null`, and everything branches off that
 * one word. There is no dialog, because this app has none: *"edited in place,
 * because a dialog for a position is a dialog too many."*
 *
 * **The airports stay live while editing.** Changing the pair is a real edit
 * and the form warns about it rather than locking it: the archive is keyed by
 * city pair, so the new pair reads a different file and the charts start empty
 * — which is a thing to be told before pressing Save, not discovered after.
 *
 * **The years still come from the horizon** — 12.263. The arrows switch the
 * calendar year shown by the strip and stop at the available years. A selection
 * can span years without changing when the strip moves.
 *
 * **Twelve are always drawn and one outside the horizon is refused by name** —
 * 12.264 and 12.184, both kept, and `monthChips` records why disabling a chip
 * does not reintroduce the hazard 12.264 refused.
 *
 * **Return is gone and is not coming back as a date** — 12.113.
 *
 * It validates before it submits rather than letting the normalizer drop a bad
 * entry silently: a route that vanishes on save looks like a broken button, and
 * the reader has no way to learn which field was the problem.
 */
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
  /*
   * Whole `YYYY-MM` strings, never bare month numbers, and that is what lets a
   * selection span two years while the strip shows one. It is also why moving
   * the year cannot un-pick anything: a cell names a month outright rather than
   * combining with a control beside it.
   */
  const [months, setMonths] = useState<string[]>(() => (editing ? [...editing.months] : []));
  /* View state of the strip alone. It is never submitted. */
  const [year, setYear] = useState(() => (editing?.months[0] ?? nextMonth(today)).slice(0, 4));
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
  const years = collectableYears(today);
  const visibleYear = years.includes(Number(year)) ? year : String(years[0] ?? today.slice(0, 4));
  const yearIndex = years.indexOf(Number(visibleYear));
  const previousYear = years[yearIndex - 1];
  const nextYear = years[yearIndex + 1];
  const chips = monthChips(visibleYear, months, today);
  const cost = passCost(months, today);
  const costMessage = describeCost(cost);

  const pair = { origin: normalizeCode(origin), destination: normalizeCode(destination) };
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
    setYear(nextMonth(today).slice(0, 4));
    setError(null);
  }

  return (
    <form
      className={styles.form}
      onSubmit={(event) => void submit(event)}
      aria-label={editing ? `Edit the watch on ${routeLabel(editing)}` : 'Add a route to watch'}
    >
      {/*
        The two airports on one row, and the row is also what their suggestion
        lists hang from — 12.268.

        `subgrid` keeps the airport labels and inputs in the form's tracks;
        the year and submit action use the space after them.
      */}
      <div className={styles.airports}>
        <AirportField
          id="airfare-origin"
          label="Origin"
          value={origin}
          onChange={(code, picked) => changeAirport('origin', code, picked)}
          align="left"
          layout="inline"
        />
        <AirportField
          id="airfare-destination"
          label="Destination"
          value={destination}
          onChange={(code, picked) => changeAirport('destination', code, picked)}
          align="right"
          layout="inline"
        />
      </div>

      <div className={styles.yearAction}>
        <output className={styles.year} aria-label="Departure year">
          {visibleYear}
        </output>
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
      </div>

      {/*
        The arrows flank the visible year of months. Twelve independent month
        toggles stay in document order between them; moving the year never
        changes which whole `YYYY-MM` values are selected.
      */}
      <div className={styles.monthNavigation}>
        <button
          type="button"
          className={styles.yearArrow}
          aria-label="Previous departure year"
          disabled={previousYear === undefined}
          onClick={() => {
            if (previousYear !== undefined) setYear(String(previousYear));
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="m10 3-5 5 5 5" />
          </svg>
        </button>
        <div className={styles.months} role="group" aria-label="Departing">
          {chips.map((chip) => (
            <button
              key={chip.month}
              type="button"
              className={[
                styles.monthChip,
                chip.selected ? styles.monthChipOn : '',
                chip.selected && chip.month < thisMonth ? styles.monthChipStale : '',
              ]
                .filter(Boolean)
                .join(' ')}
              aria-label={chip.label}
              aria-pressed={chip.selected}
              disabled={chip.refusal !== null}
              title={
                chip.refusal !== null
                  ? refusalText(chip.refusal, today)
                  : chip.selected && chip.month < thisMonth
                    ? staleText(chip.month)
                    : undefined
              }
              onClick={() => toggle(chip.month)}
            >
              {chip.short}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={styles.yearArrow}
          aria-label="Next departure year"
          disabled={nextYear === undefined}
          onClick={() => {
            if (nextYear !== undefined) setYear(String(nextYear));
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="m6 3 5 5-5 5" />
          </svg>
        </button>
      </div>

      {/*
        Warnings use a `status` region, so
        a screen reader is not interrupted by something the reader can act on at
        leisure — the `alert` node below stays reserved for what stops a save.
        The cost warning belongs here too, and one permanent region avoids a
        second grid row when there is nothing to say.
      */}
      <div className={styles.notes} role="status">
        {costMessage ? (
          <p className={cost.overrun ? styles.costLoud : styles.cost}>{costMessage}</p>
        ) : null}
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

import { useEffect, useId, useRef, useState } from 'react';

import { useQuery } from '@tanstack/react-query';
import { Skeleton } from '@/shared/ui/Skeleton';
import { airportLookup } from '../data/airportLookup';
import type { AirportMatch } from '@/shared/api/fares';

import styles from './AirportField.module.css';

// Group rapid keystrokes; a fresh cached result can be shown immediately.
const DEBOUNCE_MS = 120;

type AirportFieldProps = {
  id: string;
  label: string;
  hideLabel?: boolean;
  value: string;
  placeholder?: string;
  onChange: (code: string, selected?: boolean) => void;
  /**
   * Which edge the list is pinned to; it grows away from that edge. `right`
   * opens it leftwards, which is what the field at the end of a row needs.
   *
   * **Which edge of what depends on `layout`.** Stacked, it is the field's own
   * edge; inline, it is the caller's row.
   */
  align?: 'left' | 'right';
  /**
   * Where the label sits, and what the suggestion list hangs off — 12.265.
   *
   * `stacked` is what this field has always done: the label above the input,
   * and the list positioned against the field itself.
   *
   * `inline` puts the label beside the input, by `display: contents` on the
   * wrapper rather than a grid of its own — the caller's form owns the label
   * column, and fields that each measured their own label would not line up.
   * **It also hands the list's horizontal position to the caller**, which is a
   * contract rather than a side effect: `.control` stops being the positioning
   * context, so the caller's row must be `position: relative`, and the list
   * pins to *that* row's left or right edge and is capped at *its* width.
   *
   * The reason is a measurement — 12.268. A label beside a field pushes the
   * input inwards by the whole label column, 99px at this panel's floor,
   * and a 17rem list opening rightwards from there ran 90px past the viewport:
   * a horizontal scrollbar on the one page that must never have one. Pinned to
   * the row, the list can be neither wider than the form nor start outside it,
   * at any width and for any city name in the table.
   */
  layout?: 'stacked' | 'inline';
};

export function AirportField({
  id,
  label,
  hideLabel = false,
  value,
  placeholder,
  onChange,
  align = 'left',
  layout = 'stacked',
}: AirportFieldProps) {
  const listId = useId();
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [settled, setSettled] = useState('');
  const [highlight, setActive] = useState(0);
  const composing = useRef(false);
  const query = value.trim().toUpperCase();
  const searching = showSuggestions && query.length >= 2;

  useEffect(() => {
    if (!searching) return;
    const timer = setTimeout(() => setSettled(query), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, searching]);

  const lookup = useQuery({
    ...airportLookup(query),
    enabled: searching && settled === query,
  });
  const matches = searching ? (lookup.data?.matches ?? []) : [];
  const open = matches.length > 0;
  const active = Math.min(highlight, matches.length - 1);

  function change(text: string) {
    setActive(0);
    setShowSuggestions(!composing.current);
    onChange(composing.current ? text : text.toUpperCase());
  }

  function take(match: AirportMatch) {
    setShowSuggestions(false);
    onChange(match.code, true);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || composing.current) return;
    if (event.key === 'Escape') {
      setShowSuggestions(false);
      return;
    }
    if (!open) {
      if (event.key === 'ArrowDown' && query.length >= 2) {
        event.preventDefault();
        setActive(0);
        setShowSuggestions(true);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((index) => (index + 1) % matches.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((index) => (index - 1 + matches.length) % matches.length);
    } else if (event.key === 'Enter') {
      // Only swallow Enter when a suggestion is genuinely highlighted, so a
      // typed code still submits the form on the first press.
      event.preventDefault();
      take(matches[active]);
    }
  }

  return (
    <div className={layout === 'inline' ? `${styles.field} ${styles.inline}` : styles.field}>
      {!hideLabel && <label htmlFor={id}>{label}</label>}
      <div
        className={layout === 'inline' ? `${styles.control} ${styles.unanchored}` : styles.control}
      >
        <input
          id={id}
          aria-label={hideLabel ? label : undefined}
          value={value}
          onChange={(event) => change(event.target.value)}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={(event) => {
            composing.current = false;
            change(event.currentTarget.value);
          }}
          onKeyDown={onKeyDown}
          onClick={() => setShowSuggestions(true)}
          onFocus={() => {
            setActive(0);
            setShowSuggestions(true);
          }}
          onBlur={() => setShowSuggestions(false)}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
        />

        {searching && settled === query && !open ? (
          <span
            className={
              align === 'right' ? `${styles.lookupStatus} ${styles.leftwards}` : styles.lookupStatus
            }
            role="status"
            aria-label={lookup.data === undefined ? 'Searching airports' : undefined}
          >
            {lookup.data === undefined ? (
              <Skeleton width={110} height={12} />
            ) : (
              'No matching airports.'
            )}
          </span>
        ) : null}
        {open ? (
          <ul
            className={align === 'right' ? `${styles.list} ${styles.leftwards}` : styles.list}
            id={listId}
            role="listbox"
            aria-label={`${label} suggestions`}
          >
            {matches.map((match, index) => (
              <li
                key={match.code}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === active}
                className={index === active ? `${styles.option} ${styles.active}` : styles.option}
                // The press keeps focus in the input — otherwise blur closes the
                // list before the choice lands — and the click makes it. On a
                // phone the emulated `mousedown` a finger produces arrives late
                // and not reliably, so taking the match there missed taps; the
                // pointer covers mouse and finger alike, and a finger that
                // moves off to scroll the list never becomes a click.
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => take(match)}
                onMouseEnter={() => setActive(index)}
              >
                <span className={styles.code}>{match.code}</span>
                <span className={styles.place}>
                  {match.city}
                  {match.country ? `, ${match.country}` : ''}
                </span>
                <span className={styles.name}>{match.name}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

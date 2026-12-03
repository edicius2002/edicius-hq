import { describe, expect, it } from 'vitest';

import PAGE_SOURCE from './AirfarePage.module.css?inline';
import EDITOR_SOURCE from './RouteEditor.module.css?inline';
import DETAIL_SOURCE from './RouteDetail.module.css?inline';
import LIST_SOURCE from './RouteList.module.css?inline';
import MAP_SOURCE from './RouteMap.module.css?inline';

/* jsdom does not lay out grids or implement size containment, so these tests
 * hold the measured CSS contract that browser rendering depends on. */
const clean = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');
const PAGE = clean(PAGE_SOURCE);
const EDITOR = clean(EDITOR_SOURCE);
const DETAIL = clean(DETAIL_SOURCE);
const LIST = clean(LIST_SOURCE);
const MAP = clean(MAP_SOURCE);

function rule(local: string, from: string): string {
  const found = new RegExp(`\\._${local}_[0-9a-z]+\\s*\\{([^}]*)\\}`).exec(from);
  expect(found, `.${local} must have a rule`).not.toBeNull();
  return found?.[1] ?? '';
}

function media(source: string, query: string): string {
  const start = source.indexOf(`@media ${query}`);
  expect(start, `${query} must exist`).toBeGreaterThan(-1);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    if (source[at] === '{') depth += 1;
    if (source[at] === '}' && --depth === 0) return source.slice(open + 1, at);
  }
  throw new Error(`${query} is not closed`);
}

describe('the airfare map and route workspace', () => {
  it('spans the map across the routes and chart rows', () => {
    expect(rule('stage', MAP)).toMatch(/min-height:\s*0/);
    expect(rule('top', PAGE)).toContain("grid-template-areas: 'map routes' 'map charts'");
    expect(rule('top', PAGE)).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 45%\)/);
  });

  it('stacks routes, map and analysis in reading order on small screens', () => {
    const stacked = media(PAGE, '(max-width: 820px)');
    expect(rule('top', stacked)).toContain("grid-template-areas: 'routes' 'map' 'charts'");
    expect(rule('top', stacked)).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(rule('list', LIST)).toMatch(/overflow-y:\s*auto/);
  });

  it('fits six months per editor row and four per watched route', () => {
    const narrowList = media(LIST, '(min-width: 641px) and (max-width: 1350px)');
    const narrowestList = media(LIST, '(min-width: 641px) and (max-width: 820px)');
    expect(narrowestList).toMatch(/grid-template-columns:\s*repeat\(4, auto\)/);
    expect(rule('months', EDITOR)).toMatch(
      /grid-template-columns:\s*repeat\(6, minmax\(0, 1fr\)\)/,
    );
    expect(rule('row', LIST)).toMatch(
      /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\) 86px/,
    );
    expect(narrowList).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
  });

  it('uses the route footer width for the price, comparison and range', () => {
    expect(rule('detail', DETAIL)).toContain("grid-template-areas: 'fare meta range'");
    expect(rule('range', DETAIL)).toContain('grid-area: range');
  });
});

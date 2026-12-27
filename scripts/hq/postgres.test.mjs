import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reports } from './reports.mjs';
import { piInput } from './sources.mjs';

// Opt in with HQ_TEST_POSTGRES=1. No host ports, mounts or application credentials.
test(
  'Pi reports, owner isolation and out-of-order browser samples on PostgreSQL',
  {
    skip: process.env.HQ_TEST_POSTGRES !== '1',
  },
  () => {
    const owner = '11111111-1111-1111-1111-111111111111';
    const other = '22222222-2222-2222-2222-222222222222';
    const migration = readFileSync(
      new URL('../../neon/migrations/20261226_hq_page_views.sql', import.meta.url),
      'utf8',
    );
    const names = Object.keys(reports);
    const cache = new Map([['finance', { version: '1', at: performance.now() }]]);
    const sql = `
    create role authenticated;
    create table edicius_owners(owner_id uuid);
    insert into edicius_owners values ('${owner}');
    create function neon_owner_id() returns uuid language sql as $$ select '${owner}'::uuid $$;
    create function seace_js_trim(text) returns text language sql as $$ select trim($1) $$;
    create table fx_observations(owner_id uuid,source text,buy numeric,sell numeric,effective_at timestamptz,observed_at timestamptz);
    insert into fx_observations values ('${owner}','test',3,4,now(),now()),('${other}','hidden',1,1,now(),now());
    insert into fx_observations values ('${owner}','test',1,2,now()-interval '1 day',now()),('${owner}','z',4,5,now(),now());
    create table tweet_posts(owner_id uuid,posted_at timestamptz);
    create table finance_documents(owner_id uuid,document_key text,payload jsonb,updated_at timestamptz,revision bigint);
    insert into finance_documents values ('${owner}','finance','{"activeDiagramId":"b","diagrams":[{"id":"a"},{"id":"b","nodes":{"a":{"kind":"holding","asset":"USD","amount":20},"b":{"kind":"holding","asset":"USD","amount":30,"active":false}}}]}',now(),1);
    create table app_documents(like finance_documents);
    insert into app_documents values
      ('${owner}','greenlight','{"stats":{"2026-08-01":{"currency":"USD","Deliverable":{"amount":45.5}}}}',now(),1),
      ('${owner}','portfolio','{"positions":[{"symbol":"EXAMPLE","averageCost":2,"quantity":4}]}',now(),1),
      ('${owner}','airfare-routes','{"routes":[{"origin":"LIM","destination":"AQP","months":["2099-01"]}]}',now(),1);
    create table market_quotes(owner_id uuid, symbol text, payload jsonb, fetched_at timestamptz);
    insert into market_quotes values ('${owner}','EXAMPLE','{"price":5,"currency":"USD"}',now());
    create table fare_month_projections(origin text,destination text,month text,built_at timestamptz,payload jsonb);
    insert into fare_month_projections values ('LIM','AQP','2099-01',now(),
      jsonb_build_object('departureChecks',jsonb_build_array(
        jsonb_build_object('flightDate','2099-01-13','checkedAt',now()-interval '2 hours'),
        jsonb_build_object('flightDate','2099-01-14','checkedAt',now()-interval '26 hours','lastErrorCode','incomplete-board'),
        jsonb_build_object('flightDate','2099-01-15','checkedAt',null,'lastErrorCode','missing-board-data'))));
    create table fare_flight_projections(origin text,destination text,month text,offer jsonb,price numeric,present boolean,current_unconfirmed boolean,last_seen_at text);
    insert into fare_flight_projections values ('LIM','AQP','2099-01','{"currency":"USD","departureAt":"2099-01-13"}',120,true,false,'2026-01-01');
    create table seace_sync_state(owner_id uuid,region text,year integer,kind text,fetched_at timestamptz);
    create table seace_exclusions(owner_id uuid,record_key text);
    create table seace_records(owner_id uuid,region text,year int,kind text,payload jsonb,is_minor boolean,published_at timestamptz,open_until timestamptz);
    insert into seace_records values ('${owner}','Arequipa',2026,'notices','{}',true,now(),now()+interval '1 day');
    insert into seace_records values ('${owner}','Arequipa',2026,'notices','{"region":"Arequipa","code":" ab "}',true,now(),now()+interval '1 day');
    insert into seace_exclusions values ('${owner}','minor:["Arequipa","AB"]');
    create table sentiment_snapshots(owner_id uuid,source text,score numeric,classification text,as_of timestamptz,fetched_at timestamptz,payload jsonb);
    create table collector_runs(owner_id uuid,collector text,status text,records_seen int,records_written int,records_failed int,error_code text,heartbeat_at timestamptz,completed_at timestamptz,started_at timestamptz);
    ${piInput(owner, ['usage'], {})}
    ${migration}
    set role authenticated;
    select record_hq_view('${other}','finance',2,false,12,5,10,4,650,1);
    select record_hq_view('${other}','finance',1,true,12,5,10,0,0,0);
    reset role;
    ${piInput(owner, names, { minutes: 60, pages: ['finance', 'airfare'], year: 2026 }, undefined, new Set())}
    update market_quotes set payload='{"price":7,"currency":"USD"}';
    ${piInput(owner, ['investing'], {}, undefined, new Set(names))}
    select pg_stat_force_next_flush();
    ${piInput(owner, ['finance'], {}, cache, new Set(names))}
    update finance_documents set revision=2;
    select pg_stat_force_next_flush();
    ${piInput(owner, ['finance'], {}, cache, new Set(names))}
    ${piInput(other, ['finance'], {})}
  `;
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '-i',
        '--network',
        'none',
        '--user',
        'postgres',
        'postgres:17',
        'bash',
        '-ec',
        `initdb -D /tmp/hq -A trust >/dev/null
    pg_ctl -D /tmp/hq -l /tmp/hq-log -o "-c listen_addresses='' -k /tmp" -w start >/dev/null
    psql -h /tmp -d postgres -XqAtw -v ON_ERROR_STOP=1`,
      ],
      { input: sql, encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /ERROR:/);
    // record_hq_view returns void, so psql emits blank lines between the two cases.
    const lines = run.stdout.split(/\r?\n/).filter(Boolean);
    assert.equal(lines.pop(), 'denied');
    assert.match(lines.pop(), /^finance\|/);
    assert.deepEqual(lines.splice(-4), [
      'allowed',
      'unchanged_finance',
      'allowed',
      'version_finance 2',
    ]);
    const next = lines.pop();
    assert.equal(JSON.parse(next.slice('investing|'.length))[0].unrealized, 20);
    assert.equal(lines.pop(), 'allowed');
    assert.deepEqual(lines.splice(0, 2), ['allowed', 'usage_missing']);
    assert.equal(lines.shift(), 'allowed');
    const data = Object.fromEntries(
      lines.map((line) => [line.split('|')[0], JSON.parse(line.slice(line.indexOf('|') + 1))]),
    );
    assert.deepEqual(Object.keys(data), names);
    assert.deepEqual(
      data.dashboard.map((r) => [r.source, r.buy]),
      [
        ['test', 3],
        ['z', 4],
      ],
    );
    assert.equal(data.finance[0].balance, 20);
    assert.equal(data.greenlight[0].gross, 45.5);
    assert.equal(data.investing[0].unrealized, 12);
    assert.equal(data.airfare[0].lowest, 120);
    assert.equal(data.airfare[0].oldest_check_hours, 26);
    assert.equal(data.airfare[0].stale_days, 1);
    assert.equal(data.airfare[0].unconfirmed_days, 1);
    assert.equal(data.airfare[0].failed_days, 2);
    assert.equal(data.seace.length, 4);
    assert.equal(data.seace.find((row) => row.page === 'seace/recent').records, 1);
    assert.equal(data.usage[1].views, 1);
    assert.equal(data.usage[1].active_views, 0);
    assert.equal(data.usage[1].errors, 1);
  },
);

BEGIN;

CREATE SCHEMA precios_relay;
REVOKE ALL ON SCHEMA precios_relay FROM PUBLIC;
CREATE TABLE precios_relay.requests (
  id uuid PRIMARY KEY,
  path text NOT NULL CHECK (length(path) BETWEEN 5 AND 4096),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  status integer CHECK (status BETWEEN 200 AND 599),
  body text CHECK (octet_length(body) <= 2097152)
);
REVOKE ALL ON precios_relay.requests FROM PUBLIC;

CREATE FUNCTION precios_relay.claim()
RETURNS TABLE(request_id uuid, request_path text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  DELETE FROM precios_relay.requests WHERE expires_at <= clock_timestamp();
  UPDATE precios_relay.requests r SET claimed_at = clock_timestamp()
  FROM (
    SELECT id FROM precios_relay.requests
    WHERE (claimed_at IS NULL OR claimed_at < clock_timestamp() - interval '21 seconds')
      AND status IS NULL AND expires_at > clock_timestamp()
    ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED
  ) next
  WHERE r.id = next.id
  RETURNING r.id, r.path
$$;
CREATE FUNCTION precios_relay.finish(uuid, integer, text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE precios_relay.requests SET status = $2, body = $3
  WHERE id = $1 AND claimed_at IS NOT NULL AND status IS NULL AND expires_at > clock_timestamp()
$$;
REVOKE ALL ON FUNCTION precios_relay.claim(), precios_relay.finish(uuid,integer,text) FROM PUBLIC;
CREATE ROLE precios_relay_worker LOGIN;
GRANT USAGE ON SCHEMA precios_relay TO precios_relay_worker;
GRANT EXECUTE ON FUNCTION precios_relay.claim(), precios_relay.finish(uuid,integer,text) TO precios_relay_worker;
COMMIT;

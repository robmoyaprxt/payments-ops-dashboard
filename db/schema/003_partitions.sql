-- Hourly partition upkeep (D-04). The ingest service calls these every 10 minutes under an advisory lock.
-- Run after 001_tables.sql, as an administrator.
--
-- The ingest role (ops_writer) does not own the tables, so it cannot create or drop partitions itself. Both functions
-- run with the owner's rights (SECURITY DEFINER) and are executable by ops_writer only. Because of that they:
--   - accept only the five partitioned tables of this design (allowlist), never any other table;
--   - pin search_path, so a caller cannot redirect a name to its own objects;
--   - read and write partition hours in UTC explicitly, so the session time zone changes nothing;
--   - set lock_timeout: creating or dropping a partition takes an ACCESS EXCLUSIVE lock on the parent table, which
--     waits behind running page queries and blocks every query that arrives after it. With 1 s the call gives up
--     instead, and the next run (10 minutes later, 6 hours of partitions ahead) tries again;
--   - refuse to create more than 48 partitions in one call, or to drop anything newer than 24 hours.
SET ROLE ops_owner;
SET search_path = ops_metrics;

CREATE OR REPLACE FUNCTION ops_metrics.partition_parent_allowed(p_parent regclass) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
    SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.oid = p_parent AND c.relkind = 'p' AND n.nspname = 'ops_metrics'
                      AND c.relname IN ('txn_event', 'instance_health', 'txn_rollup_1m', 'txn_rollup_lat_1m', 'txn_rollup_fam_1m'))
$$;

-- Creates every hourly partition of p_parent that overlaps [p_from, p_to]. Returns how many were new.
CREATE OR REPLACE FUNCTION ops_metrics.ensure_hourly_partitions(
    p_parent regclass, p_from timestamptz, p_to timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops_metrics, pg_catalog SET lock_timeout = '1s' AS $$
DECLARE
    h       timestamptz := date_trunc('hour', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    created integer := 0;
    pname   text;
    base    text;
BEGIN
    IF NOT ops_metrics.partition_parent_allowed(p_parent) THEN
        RAISE EXCEPTION 'partition upkeep is not allowed on %', p_parent;
    END IF;
    IF p_to - p_from > interval '48 hours' THEN
        RAISE EXCEPTION 'refusing to create more than 48 hourly partitions in one call (% to %)', p_from, p_to;
    END IF;
    base := (SELECT relname FROM pg_class WHERE oid = p_parent);
    WHILE h <= p_to LOOP
        pname := format('%s_p%s', base, to_char(h AT TIME ZONE 'UTC', 'YYYYMMDDHH24'));
        IF to_regclass(format('ops_metrics.%I', pname)) IS NULL THEN
            -- Bounds written as UTC literals, so they do not depend on the session time zone either.
            EXECUTE format('CREATE TABLE ops_metrics.%I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)',
                           pname, p_parent,
                           to_char(h AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:00:00+00'),
                           to_char((h + interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:00:00+00'));
            created := created + 1;
        END IF;
        h := h + interval '1 hour';
    END LOOP;
    RETURN created;
END $$;

-- Drops every hourly partition of p_parent whose whole hour ended at or before p_cutoff. Returns how many.
-- The hour comes from the partition name (YYYYMMDDHH24, UTC), read as UTC with make_timestamptz. The first version
-- used to_timestamp, which reads the name in the session time zone: in a zone ahead of UTC it dropped partitions
-- still inside the 24-hour window.
CREATE OR REPLACE FUNCTION ops_metrics.drop_hourly_partitions_before(
    p_parent regclass, p_cutoff timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ops_metrics, pg_catalog SET lock_timeout = '1s' AS $$
DECLARE
    child   record;
    hour_at timestamptz;
    dropped integer := 0;
    s       text;
BEGIN
    IF NOT ops_metrics.partition_parent_allowed(p_parent) THEN
        RAISE EXCEPTION 'partition upkeep is not allowed on %', p_parent;
    END IF;
    IF p_cutoff > now() - interval '24 hours' THEN
        RAISE EXCEPTION 'refusing to drop partitions newer than 24 hours (cutoff %)', p_cutoff;
    END IF;
    FOR child IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
                  WHERE i.inhparent = p_parent ORDER BY c.relname LOOP
        s := right(child.relname, 10);
        IF s !~ '^\d{10}$' THEN
            RAISE EXCEPTION 'unexpected partition name %', child.relname;
        END IF;
        hour_at := make_timestamptz(substr(s, 1, 4)::int, substr(s, 5, 2)::int, substr(s, 7, 2)::int,
                                    substr(s, 9, 2)::int, 0, 0, 'UTC');
        IF hour_at + interval '1 hour' <= p_cutoff THEN
            EXECUTE format('DROP TABLE ops_metrics.%I', child.relname);
            dropped := dropped + 1;
        END IF;
    END LOOP;
    RETURN dropped;
END $$;

REVOKE ALL ON FUNCTION ops_metrics.ensure_hourly_partitions(regclass, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops_metrics.drop_hourly_partitions_before(regclass, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops_metrics.ensure_hourly_partitions(regclass, timestamptz, timestamptz) TO ops_writer;
GRANT EXECUTE ON FUNCTION ops_metrics.drop_hourly_partitions_before(regclass, timestamptz) TO ops_writer;

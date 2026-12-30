-- Hourly partition upkeep (D-04). The ingest service calls these every 10 minutes under an advisory lock.
-- Run after 001_tables.sql, as an administrator.
SET ROLE ops_owner;
SET search_path = ops_metrics;

-- Creates every hourly partition of p_parent that overlaps [p_from, p_to]. Returns how many were new.
CREATE OR REPLACE FUNCTION ops_metrics.ensure_hourly_partitions(
    p_parent regclass, p_from timestamptz, p_to timestamptz) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    h       timestamptz := date_trunc('hour', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    created integer := 0;
    pname   text;
    base    text := (SELECT relname FROM pg_class WHERE oid = p_parent);
BEGIN
    WHILE h <= p_to LOOP
        pname := format('%s_p%s', base, to_char(h AT TIME ZONE 'UTC', 'YYYYMMDDHH24'));
        IF to_regclass(format('ops_metrics.%I', pname)) IS NULL THEN
            EXECUTE format('CREATE TABLE ops_metrics.%I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)',
                           pname, p_parent, h, h + interval '1 hour');
            created := created + 1;
        END IF;
        h := h + interval '1 hour';
    END LOOP;
    RETURN created;
END $$;

-- Drops every hourly partition of p_parent whose whole hour ended before p_cutoff. Returns how many.
CREATE OR REPLACE FUNCTION ops_metrics.drop_hourly_partitions_before(
    p_parent regclass, p_cutoff timestamptz) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    child   record;
    hour_at timestamptz;
    dropped integer := 0;
BEGIN
    FOR child IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
                  WHERE i.inhparent = p_parent LOOP
        hour_at := to_timestamp(right(child.relname, 10), 'YYYYMMDDHH24') AT TIME ZONE 'UTC';
        IF hour_at + interval '1 hour' <= p_cutoff THEN
            EXECUTE format('DROP TABLE ops_metrics.%I', child.relname);
            dropped := dropped + 1;
        END IF;
    END LOOP;
    RETURN dropped;
END $$;

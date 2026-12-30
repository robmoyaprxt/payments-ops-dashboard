-- Tables from design.md section 2a. Run after 000_roles.sql, as an administrator.
SET ROLE ops_owner;
SET search_path = ops_metrics;

-- One row per message processed. Partitioned by hour on event_time, kept 24 hours (D-04).
CREATE TABLE IF NOT EXISTS txn_event (
    event_id       uuid        NOT NULL,
    event_time     timestamptz NOT NULL,           -- set once at capture; partition key
    schema_version smallint    NOT NULL DEFAULT 1,
    tenant_id      text,                           -- NULL: heartbeats and unroutable BINs (R-DATA-06)
    vendor_id      text        NOT NULL DEFAULT 'unknown',
    instance_id    text        NOT NULL,
    mti            char(4)     NOT NULL,
    message_class  text        NOT NULL
        CHECK (message_class IN ('authorization', 'financial', 'advice', 'reversal', 'network')),
    family         text,
    outcome_code   text        NOT NULL,           -- vendor's code as received; 'NR' = no response
    outcome_class  text        NOT NULL
        CHECK (outcome_class IN ('approved', 'declined', 'system_error', 'format_error', 'timeout', 'unmapped')),
    amount_minor   bigint,
    currency       char(3),
    latency_ms     integer,
    ingested_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, event_time)             -- R-DATA-03: partition column must be in the key
) PARTITION BY RANGE (event_time);

-- Only the indexes the design names or a measurement has shown to be needed.
CREATE INDEX IF NOT EXISTS txn_event_tenant_time ON txn_event (tenant_id, event_time);
CREATE INDEX IF NOT EXISTS txn_event_vendor_time ON txn_event (vendor_id, event_time);
-- Added after phase 2: the transaction list (newest 100 rows) scanned and sorted every partition without it, 0.8 s for the
-- operator view; with it the newest partition is read in order, 10 ms. Costs about 150 MB at 3 M rows a day.
CREATE INDEX IF NOT EXISTS txn_event_time_desc ON txn_event (event_time DESC, event_id DESC);

-- One row per health event from a connector instance, per Kafka partition (R-OPS-11).
CREATE TABLE IF NOT EXISTS instance_health (
    instance_id     text        NOT NULL,
    kafka_partition smallint    NOT NULL,
    started_at      timestamptz NOT NULL,
    sent_at         timestamptz NOT NULL,
    captured_total  bigint      NOT NULL,
    dropped_total   bigint      NOT NULL,
    PRIMARY KEY (instance_id, kafka_partition, sent_at)
) PARTITION BY RANGE (sent_at);

-- One row per vendor, updated only forward in time by the ingest service (R-VIEW-08).
CREATE TABLE IF NOT EXISTS vendor_link (
    vendor_id            text        PRIMARY KEY,
    last_heartbeat_at    timestamptz NOT NULL,
    heartbeat_interval_s integer     NOT NULL DEFAULT 60
);

-- Expected (tenant, vendor) pairs, from configuration (R-VIEW-05, R-VIEW-10).
CREATE TABLE IF NOT EXISTS source_registry (
    tenant_id    text PRIMARY KEY,
    vendor_id    text NOT NULL,
    display_name text NOT NULL
);

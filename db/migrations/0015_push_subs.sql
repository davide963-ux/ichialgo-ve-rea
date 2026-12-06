-- Web Push subscriptions.
--
-- One row per browser that asked to be told about a signal. The endpoint is
-- the primary key because that is what the push service issues and what
-- identifies the subscription to it: the same browser re-subscribing after a
-- key rotation gets a NEW endpoint, so there is nothing to reconcile - the old
-- row simply stops working and is pruned on its next failed send.
--
-- There is no user here, and deliberately so. A subscription is anonymous: the
-- endpoint is a bearer capability to show a notification on one device, and
-- storing nothing beside it means this table cannot identify anybody even if
-- it leaks.
create table if not exists push_subs (
  endpoint   text primary key,
  -- The subscription's public key and auth secret, base64url as the browser
  -- gave them. Required to encrypt a payload for this endpoint; useless
  -- without the endpoint itself.
  p256dh     text        not null,
  auth       text        not null,
  created_at timestamptz not null default now(),
  -- When this endpoint last accepted a push. A row that has never succeeded
  -- and is months old is junk somebody POSTed; one that used to work and
  -- stopped is a device that went away.
  last_ok    timestamptz,
  -- Consecutive soft failures. Hard failures (404/410 - the push service
  -- saying the subscription is permanently gone) delete the row instead, so
  -- this only ever counts 429s and 5xxs.
  failures   integer     not null default 0
);

-- The send path reads every row each time, so no index is needed for it. This
-- one is for pruning: find the junk that never worked without scanning the
-- live subscriptions.
create index if not exists push_subs_dead_idx on push_subs (created_at) where last_ok is null;

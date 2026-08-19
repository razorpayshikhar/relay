CREATE DATABASE relay_test;
\connect relay
CREATE EXTENSION IF NOT EXISTS pg_trgm;
\connect relay_test
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- OR-combines tsqueries, for keyword search.
--
-- A question in plain language ("what is the late fee on INV-2024-0042?")
-- shares only some of its words with the passage that answers it. An AND
-- query (plainto_tsquery, websearch_to_tsquery) would then match nothing,
-- so retrieval builds one tsquery per word and ORs them together. Postgres
-- has the || operator (tsquery_or) but no aggregate for it.

CREATE AGGREGATE tsquery_or_agg(tsquery) (
  SFUNC = tsquery_or,
  STYPE = tsquery
);
GRANT EXECUTE ON FUNCTION tsquery_or_agg(tsquery) TO docchat_app;

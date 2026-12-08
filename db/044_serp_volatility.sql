-- SERP volatility (Semrush Sensor parity): the daily rank check keeps each keyword's top 10 organic pages (host and
-- path, in order) from the results page it already reads, so day-to-day change in Google's results can be measured
-- at no extra cost. Older checks have none (NULL).
ALTER TABLE keyword_ranks ADD COLUMN top10 text[] CHECK (top10 IS NULL OR cardinality(top10) <= 10);

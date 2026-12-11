-- DataForSEO pull mode (owner request 2026-12-11): manual = pulls only when someone presses a button (cooldown
-- between refreshes); auto = the server also refreshes the client's market data by itself every cooldown_minutes
-- (at least 15) while the monthly budget has room.
ALTER TABLE market_budgets ADD COLUMN mode text NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual', 'auto'));
ALTER TABLE market_budgets ADD CONSTRAINT market_budgets_auto_minutes CHECK (mode = 'manual' OR cooldown_minutes >= 15);

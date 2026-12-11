-- Several AIs per client (2026-12-11): one for writing (pages, posts, image descriptions, fixes) and, optionally, a
-- separate one for images, e.g. Claude writes and Gemini (Google AI Studio) or ChatGPT makes images. Existing rows
-- are the writing AI; a writing AI that can make images still does so when no image AI is set.
ALTER TABLE client_ai ADD COLUMN purpose text NOT NULL DEFAULT 'text' CHECK (purpose IN ('text', 'image'));
ALTER TABLE client_ai ADD CONSTRAINT client_ai_image_provider CHECK (purpose <> 'image' OR (provider <> 'anthropic' AND image_model <> ''));
ALTER TABLE client_ai DROP CONSTRAINT client_ai_pkey;
ALTER TABLE client_ai ADD PRIMARY KEY (client_id, purpose);
GRANT SELECT (purpose) ON client_ai TO ordix_member;

-- Video: a client's video library. People upload videos (from a phone, or exported from Final Cut, Premiere,
-- DaVinci Resolve, CapCut or any editor), Ordix makes edited copies with FFmpeg on the server (trim, square,
-- vertical or landscape, smaller web versions, mute), and any video can be downloaded with an FCPXML project for
-- Final Cut Pro or DaVinci Resolve. Edits always make a new file; the original is kept. Files live in MEDIA_DIR/video
-- under random 128-bit names (so they can be posted later); removing a video deletes the file and keeps the record.

CREATE TABLE video_files (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id     uuid NOT NULL REFERENCES agencies(id) DEFAULT current_agency_id(),
  client_id     uuid NOT NULL,
  file_name     text NOT NULL UNIQUE CHECK (file_name ~ '^[0-9a-f]{32}\.(mp4|mov)$'),
  original_name text NOT NULL DEFAULT '' CHECK (length(original_name) <= 200),
  content_type  text NOT NULL CHECK (content_type IN ('video/mp4','video/quicktime')),
  bytes         bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  duration      numeric(10,3) NOT NULL DEFAULT 0,
  width         int NOT NULL DEFAULT 0,
  height        int NOT NULL DEFAULT 0,
  fps           text NOT NULL DEFAULT '' CHECK (fps ~ '^([0-9]{1,6}/[0-9]{1,6})?$'),
  has_audio     boolean NOT NULL DEFAULT false,
  video_codec   text NOT NULL DEFAULT '' CHECK (length(video_codec) <= 40),
  source        text NOT NULL CHECK (source IN ('upload','edit')),
  parent_id     uuid REFERENCES video_files(id),
  edit          jsonb,
  status        text NOT NULL DEFAULT 'ready' CHECK (status IN ('processing','ready','failed','removed')),
  error         text,
  created_by    text NOT NULL DEFAULT current_setting('app.actor', true),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  removed_by    text,
  removed_at    timestamptz,
  FOREIGN KEY (agency_id, client_id) REFERENCES clients (agency_id, id),
  CHECK ((source = 'edit') = (parent_id IS NOT NULL AND edit IS NOT NULL))
);
CREATE INDEX video_files_client ON video_files (client_id, created_at DESC);
CREATE TRIGGER video_files_audit AFTER INSERT OR UPDATE ON video_files FOR EACH ROW EXECUTE FUNCTION audit_row_change('id', 'agency_id');
CREATE TRIGGER video_files_no_delete BEFORE DELETE ON video_files FOR EACH ROW EXECUTE FUNCTION forbid_change();
GRANT SELECT ON video_files TO ordix_member;
-- Members add videos (social edit); processing results and removal are written by Ordix after its checks.
GRANT INSERT (client_id, file_name, original_name, content_type, bytes, duration, width, height, fps, has_audio, video_codec, source, parent_id, edit, status)
  ON video_files TO ordix_member;
ALTER TABLE video_files ENABLE ROW LEVEL SECURITY;
CREATE POLICY video_read ON video_files FOR SELECT TO ordix_member
  USING (can_reach_client(client_id) AND (current_can('social', 'view') OR current_can('ads', 'view')));
CREATE POLICY video_add ON video_files FOR INSERT TO ordix_member
  WITH CHECK (agency_id = current_agency_id() AND can_reach_client(client_id) AND (current_can('social', 'edit') OR current_can('ads', 'edit'))
              AND (parent_id IS NULL OR EXISTS (SELECT 1 FROM video_files p WHERE p.id = video_files.parent_id AND p.client_id = video_files.client_id AND p.status = 'ready')));

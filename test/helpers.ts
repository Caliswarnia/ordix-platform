import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { DbConfig } from '../src/db.ts';

export const MIGRATIONS = ['001_core.sql', '002_sign_in.sql', '003_connections.sql', '004_meta.sql', '005_idle_limit.sql', '006_reconnect.sql', '007_ai_search.sql', '008_competitors.sql', '009_backlinks.sql', '010_ops.sql', '011_paid_media.sql', '012_social_posts.sql', '013_site_health.sql', '014_assistant.sql', '015_site_prs.sql', '016_site_cms.sql', '017_x_posting.sql', '018_market_data.sql', '019_ai_studio.sql', '020_video.sql', '021_infrastructure.sql', '022_billing.sql', '023_keywords.sql', '024_traffic.sql', '025_link_profile.sql', '026_writing.sql', '027_local.sql', '028_content_gap.sql', '029_alerts.sql', '030_prompt_tracking.sql', '031_reports.sql', '032_mentions.sql', '033_batch.sql', '034_clusters.sql', '035_content_inventory.sql', '036_web_analytics.sql', '037_indexnow.sql', '038_gbp.sql', '039_portfolios.sql', '040_ai_fixes.sql', '041_api_keys.sql', '042_market_budgets.sql', '043_ad_research.sql', '044_serp_volatility.sql', '045_log_analysis.sql', '046_ai_mode.sql', '047_linkedin.sql', '048_gbp_social.sql', '049_social_metrics.sql', '050_social_comments.sql', '051_social_queue.sql', '052_social_snippets.sql', '053_social_feeds.sql', '054_first_comment.sql', '055_link_tracking.sql', '056_post_labels.sql', '057_social_notices.sql', '058_video_posts.sql', '059_media_buying.sql', '060_google_ads.sql', '061_media_rules.sql', '062_microsoft_ads.sql', '063_tiktok_ads.sql', '064_linkedin_ads.sql', '065_tiktok_posts.sql', '066_tiktok_stats.sql', '067_budget_moves.sql', '068_youtube_posts.sql', '069_threads.sql', '070_bluesky.sql', '071_review_links.sql', '072_review_link_emails.sql', '073_pinterest.sql', '074_post_images.sql', '075_pinterest_ads.sql', '076_image_alts.sql', '077_repeat_posts.sql', '078_bio_pages.sql', '079_ad_leads.sql', '080_post_notes.sql', '081_lead_replies.sql', '082_lead_quality.sql', '083_report_leads.sql', '084_lead_speed.sql', '085_lead_nudges.sql', '086_lead_links.sql', '087_auto_pull.sql', '088_keep_password.sql', '089_saved_replies.sql', '090_approval_reminders.sql', '091_lead_assignment.sql', '092_lead_rotation.sql', '093_comment_hiding.sql', '094_lead_won.sql', '095_lead_web_forms.sql', '096_lead_follow_ups.sql', '097_lead_notes.sql', '098_lead_templates.sql', '099_lead_imports.sql', '100_client_ai_purpose.sql', '101_comment_reminders.sql', '102_not_fit_reasons.sql', '103_network_texts.sql', '104_lead_goals.sql', '105_calendar_feeds.sql', '106_post_words.sql', '107_content_mix.sql', '108_story_posts.sql', '109_job_openings.sql', '110_bio_jobs.sql', '111_job_close_dates.sql', '112_job_page_views.sql', '113_job_view_sources.sql', '114_job_apply_sources.sql'];

export function psql(c: DbConfig, sql: string): string {
  return execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', c.host, '-p', String(c.port), '-U', c.user, '-d', c.database],
    { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}

/** A throwaway database with every migration applied. */
export function freshDb(tag: string): { cfg: DbConfig; drop: () => void } {
  const cfg: DbConfig = {
    host: process.env.PGHOST ?? '/var/run/postgresql',
    port: Number(process.env.PGPORT ?? 5432),
    user: process.env.PGUSER ?? 'postgres',
    database: `ordix_${tag}_${process.pid}`,
  };
  const admin = { ...cfg, database: 'postgres' };
  psql(admin, `CREATE DATABASE ${cfg.database};`);
  // The role is cluster-wide and test files run in parallel: create it here, tolerating a race, so the
  // migration's IF NOT EXISTS check finds it (two files creating it at once made runs fail now and then).
  psql(admin, `DO $$ BEGIN CREATE ROLE ordix_member NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;`);
  for (const f of MIGRATIONS) psql(cfg, readFileSync(new URL(`../db/${f}`, import.meta.url), 'utf8'));
  return { cfg, drop: () => { psql(admin, `DROP DATABASE IF EXISTS ${cfg.database} WITH (FORCE);`); } };
}

/** Runs fn and returns the database error text it raised (fails the test if nothing was raised). */
export function errorOf(fn: () => unknown): string {
  try { fn(); } catch (e) { return String((e as { stderr?: string }).stderr ?? e); }
  throw new Error('Expected an error, but the call succeeded');
}

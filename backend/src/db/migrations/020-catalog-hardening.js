export const version = 20
export const name = 'catalog-hardening'

export function up(db) {
  db.exec(`
    ALTER TABLE catalog_runs ADD COLUMN reconciliation TEXT;
    ALTER TABLE file_tags ADD COLUMN catalog_revision INTEGER;

    -- Existing confirmations were recorded as labels, without transferring ownership.
    UPDATE file_tags AS ft SET catalog_run=coalesce((
      SELECT max(i.run_id) FROM catalog_items i JOIN catalog_runs r ON r.id=i.run_id
      JOIN tags t ON t.id=ft.tag_id JOIN tag_categories c ON c.id=t.category_id
      JOIN json_each(i.result,'$.existing') e ON e.value=c.name || ' / ' || t.name
      WHERE i.file_id=ft.file_id AND i.run_id>ft.catalog_run AND r.state!='undone'
    ),ft.catalog_run) WHERE catalog_run IS NOT NULL AND source='agent';
    UPDATE file_tags AS ft SET catalog_revision=(
      SELECT revision FROM catalog_items WHERE run_id=ft.catalog_run AND file_id=ft.file_id
    ) WHERE catalog_run IS NOT NULL AND source='agent';

    -- Activity undo can restore a link from an older snapshot. Drop only that stale row.
    -- Existing links are kept on upgrade: only future replacements clear them.
    CREATE TRIGGER catalog_restore AFTER INSERT ON file_tags
      WHEN NEW.catalog_run IS NOT NULL AND NEW.catalog_revision IS NULL AND NEW.source='agent' BEGIN
        UPDATE file_tags SET catalog_revision=(SELECT revision FROM catalog_items
          WHERE run_id=NEW.catalog_run AND file_id=NEW.file_id)
          WHERE file_id=NEW.file_id AND tag_id=NEW.tag_id;
        DELETE FROM file_tags WHERE file_id=NEW.file_id AND tag_id=NEW.tag_id AND catalog_revision!=(
          SELECT media_rev FROM files WHERE id=NEW.file_id);
      END;
    CREATE TRIGGER catalog_replacement AFTER UPDATE OF media_rev ON files
      WHEN NEW.media_rev!=OLD.media_rev BEGIN
        DELETE FROM file_tags WHERE file_id=NEW.id AND catalog_run IS NOT NULL AND source='agent'
          AND catalog_revision!=NEW.media_rev;
      END;

    -- Server preflight never launched a model, including failures archived before upgrade.
    UPDATE catalog_items SET tokens=0,cost_usd=0,usage='{"total_tokens":0,"cost_usd":0}'
      WHERE failure_code='media_changed' AND model IS NULL AND usage IS NULL;
    UPDATE catalog_failures SET decision=json_set(decision,'$.tokens',0,'$.cost_usd',0,
      '$.usage',json('{"total_tokens":0,"cost_usd":0}'))
      WHERE json_extract(decision,'$.failure_code')='media_changed'
        AND json_extract(decision,'$.model') IS NULL AND json_extract(decision,'$.usage') IS NULL;
  `)
}

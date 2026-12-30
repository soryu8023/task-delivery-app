-- 002: 任务级承诺日期与报告生命周期（替代关系/唯一当前有效）

-- 1) 任务级承诺日期（现有行默认 NULL，不用项目承诺回填）
ALTER TABLE tasks ADD COLUMN commitment_date TEXT
  CHECK (commitment_date IS NULL OR (
    length(commitment_date) = 10 AND
    commitment_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
  ));

-- 2) 报告替代指针（保持 status 枚举 valid/expired 不变）
ALTER TABLE risk_reports ADD COLUMN superseded_by_report_id TEXT REFERENCES risk_reports(id);

-- 3) 规范化历史同批次多个 valid 报告：每批次只保留最新一份为 valid
CREATE TEMP TABLE _m002_keep AS
SELECT batch_id, id AS keep_id, generated_at AS keep_generated_at
FROM (
  SELECT batch_id, id, generated_at,
         ROW_NUMBER() OVER (PARTITION BY batch_id ORDER BY generated_at DESC, id DESC) AS rn
  FROM risk_reports
  WHERE status = 'valid'
) WHERE rn = 1;

CREATE TEMP TABLE _m002_supersede AS
SELECT r.id AS old_id, r.batch_id, k.keep_id, k.keep_generated_at
FROM risk_reports r
JOIN _m002_keep k ON k.batch_id = r.batch_id
WHERE r.status = 'valid' AND r.id <> k.keep_id;

UPDATE risk_reports
SET status = 'expired',
    expired_at = (SELECT s.keep_generated_at FROM _m002_supersede s WHERE s.old_id = risk_reports.id),
    expired_reason = 'SUPERSEDED_BY_NEW_REPORT',
    superseded_by_report_id = (SELECT s.keep_id FROM _m002_supersede s WHERE s.old_id = risk_reports.id),
    comparison_json = '{"reason":"SUPERSEDED_BY_NEW_REPORT"}'
WHERE id IN (SELECT old_id FROM _m002_supersede);

INSERT INTO report_expiration_events
  (id, report_id, trigger_type, trigger_object_id, reason, comparison_json, expired_at)
SELECT 'rex_mig_' || s.old_id, s.old_id, 'SUPERSEDED_BY_NEW_REPORT', s.keep_id,
       'SUPERSEDED_BY_NEW_REPORT', '{"reason":"SUPERSEDED_BY_NEW_REPORT"}', s.keep_generated_at
FROM _m002_supersede s;

DROP TABLE _m002_supersede;
DROP TABLE _m002_keep;

-- 4) 同批次最多一份当前有效报告
CREATE UNIQUE INDEX ux_reports_current_valid ON risk_reports(batch_id) WHERE status = 'valid';

-- 5) 替代关系写入后不可篡改
CREATE TRIGGER trg_reports_superseded_immutable
BEFORE UPDATE OF superseded_by_report_id ON risk_reports
WHEN OLD.superseded_by_report_id IS NOT NULL
  AND NEW.superseded_by_report_id IS NOT OLD.superseded_by_report_id
BEGIN
  SELECT RAISE(ABORT, 'report supersession immutable');
END;

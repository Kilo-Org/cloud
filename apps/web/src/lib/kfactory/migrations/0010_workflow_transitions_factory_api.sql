ALTER TABLE factory.task_revisions
  ADD COLUMN task_state text NOT NULL DEFAULT 'open';

ALTER TABLE factory.task_revisions
  ADD CONSTRAINT factory_task_revision_task_state
  CHECK (length(task_state) BETWEEN 1 AND 100);

UPDATE factory.task_revisions tr
SET task_state = initial.state
FROM (
  SELECT
    cr.configuration_id,
    cr.id,
    cr.workflow->'taskMachine'->>'initial' AS state
  FROM factory.configuration_revisions cr
) initial
WHERE tr.configuration_id = initial.configuration_id
  AND tr.configuration_revision_id = initial.id
  AND initial.state IS NOT NULL
  AND length(initial.state) BETWEEN 1 AND 100;

ALTER TABLE factory.task_revision_units
  ADD COLUMN version integer NOT NULL DEFAULT 1;

ALTER TABLE factory.task_revision_units
  ADD CONSTRAINT factory_task_unit_version
  CHECK (version > 0);

ALTER TABLE factory.journal
  ADD COLUMN unit_id text,
  ADD COLUMN condition_id text,
  ADD COLUMN transition_id text,
  ADD COLUMN from_state text,
  ADD COLUMN to_state text,
  ADD COLUMN evidence jsonb;

ALTER TABLE factory.journal
  ADD CONSTRAINT factory_journal_unit
  CHECK (unit_id IS NULL OR length(unit_id) BETWEEN 1 AND 100);

ALTER TABLE factory.journal
  ADD CONSTRAINT factory_journal_condition
  CHECK (condition_id IS NULL OR length(condition_id) BETWEEN 1 AND 100);

ALTER TABLE factory.journal
  ADD CONSTRAINT factory_journal_transition
  CHECK (transition_id IS NULL OR length(transition_id) BETWEEN 1 AND 100);

ALTER TABLE factory.journal
  ADD CONSTRAINT factory_journal_from_state
  CHECK (from_state IS NULL OR length(from_state) BETWEEN 1 AND 100);

ALTER TABLE factory.journal
  ADD CONSTRAINT factory_journal_to_state
  CHECK (to_state IS NULL OR length(to_state) BETWEEN 1 AND 100);

CREATE TABLE factory.manual_assertions (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  task_id uuid NOT NULL,
  target_kind text NOT NULL,
  unit_id text,
  condition_id text NOT NULL,
  asserted boolean NOT NULL,
  version integer NOT NULL,
  namespace text NOT NULL DEFAULT 'planning',
  contract_publication_id uuid,
  contract_document_id uuid,
  contract_document_revision_id uuid,
  environment text,
  build text,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT factory_manual_assertions_task_fk
    FOREIGN KEY (task_id) REFERENCES factory.tasks(id),
  CONSTRAINT factory_manual_assertions_publication_fk
    FOREIGN KEY (task_id, contract_publication_id)
    REFERENCES factory.artifact_publications(task_id, id),
  CONSTRAINT factory_manual_assertions_revision_fk
    FOREIGN KEY (contract_publication_id, contract_document_id, contract_document_revision_id)
    REFERENCES factory.artifact_publications(id, document_id, document_revision_id),
  CONSTRAINT factory_manual_assertion_owner CHECK (length(owner_id) > 0),
  CONSTRAINT factory_manual_assertion_actor CHECK (length(actor) > 0),
  CONSTRAINT factory_manual_assertion_condition
    CHECK (length(condition_id) BETWEEN 1 AND 100),
  CONSTRAINT factory_manual_assertion_version CHECK (version > 0),
  CONSTRAINT factory_manual_assertion_namespace
    CHECK (length(namespace) BETWEEN 1 AND 100),
  CONSTRAINT factory_manual_assertion_target CHECK (
    (target_kind = 'task' AND unit_id IS NULL)
    OR (
      target_kind = 'unit'
      AND unit_id IS NOT NULL
      AND length(unit_id) BETWEEN 1 AND 100
    )
  ),
  CONSTRAINT factory_manual_assertion_simulation CHECK (
    (
      contract_publication_id IS NULL
      AND contract_document_id IS NULL
      AND contract_document_revision_id IS NULL
      AND environment IS NULL
      AND build IS NULL
    )
    OR (
      contract_publication_id IS NOT NULL
      AND contract_document_id IS NOT NULL
      AND contract_document_revision_id IS NOT NULL
      AND environment IS NOT NULL
      AND length(environment) BETWEEN 1 AND 200
      AND build IS NOT NULL
      AND length(build) BETWEEN 1 AND 200
    )
  ),
  CONSTRAINT factory_manual_assertion_withdrawn_check CHECK (
    asserted
    OR (
      contract_publication_id IS NULL
      AND contract_document_id IS NULL
      AND contract_document_revision_id IS NULL
      AND environment IS NULL
      AND build IS NULL
    )
  )
);

CREATE UNIQUE INDEX factory_manual_assertions_task_condition_version_unique
  ON factory.manual_assertions (task_id, condition_id, version)
  WHERE target_kind = 'task' AND unit_id IS NULL;

CREATE UNIQUE INDEX factory_manual_assertions_unit_condition_version_unique
  ON factory.manual_assertions (task_id, unit_id, condition_id, version)
  WHERE target_kind = 'unit' AND unit_id IS NOT NULL;

CREATE INDEX factory_manual_assertions_latest_idx
  ON factory.manual_assertions (owner_id, task_id, target_kind, unit_id, condition_id, version DESC);

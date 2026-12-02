SET LOCAL ROLE uts_owner;

-- A fresh prepare writes authority_hold_effects and then reads readiness. One
-- transaction taking the exclusive locks of both relations in the opposite
-- order can deadlock with it, so every relation's change is its own migration:
-- 0043 changes readiness, 0044 changes subject_operations, and this file
-- changes the effects table. The bound is added unvalidated here; a later
-- migration validates it outside the exclusive-lock window.
ALTER TABLE uts.authority_hold_effects DROP CONSTRAINT authority_hold_effects_position_check;
ALTER TABLE uts.authority_hold_effects
  ADD CONSTRAINT authority_hold_effects_position_check CHECK (position BETWEEN 1 AND 4096) NOT VALID;

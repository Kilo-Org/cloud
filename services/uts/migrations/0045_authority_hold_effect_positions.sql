SET LOCAL ROLE uts_owner;

-- A fresh prepare writes authority_hold_effects and then reads readiness. One
-- transaction taking the exclusive locks of both relations in the opposite
-- order can deadlock with it, so every relation's change is its own migration:
-- 0043 changes readiness, 0044 changes subject_operations, and this file
-- changes the effects table.
--
-- The widened bound stays NOT VALID: it is enforced for every new row at once,
-- and every historical row was admitted under the previous 1..64 bound, which
-- is a subset of 1..4096. Replacing the check takes ACCESS EXCLUSIVE; a
-- standalone VALIDATE CONSTRAINT scans under SHARE UPDATE EXCLUSIVE, so it is
-- not needed for the bound to hold.
ALTER TABLE uts.authority_hold_effects DROP CONSTRAINT authority_hold_effects_position_check;
ALTER TABLE uts.authority_hold_effects
  ADD CONSTRAINT authority_hold_effects_position_check CHECK (position BETWEEN 1 AND 4096) NOT VALID;

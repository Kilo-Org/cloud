SET LOCAL ROLE uts_owner;

-- Validate the widened effect bound (0045) in a late, separate transaction, so
-- no prepare and no earlier migration waits behind the effects exclusive lock.
-- Numbers 0047-0051 belong to other changes; this file only depends on 0045.
ALTER TABLE uts.authority_hold_effects VALIDATE CONSTRAINT authority_hold_effects_position_check;

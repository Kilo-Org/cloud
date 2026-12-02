SET LOCAL ROLE uts_owner;

-- Validate the widened effect bound in a later transaction, so no prepare and
-- no earlier migration waits behind the effects exclusive lock.
ALTER TABLE uts.authority_hold_effects VALIDATE CONSTRAINT authority_hold_effects_position_check;

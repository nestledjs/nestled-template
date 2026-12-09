-- A membership's role, an invitation's role and a team membership's role belong to the same
-- organization as the membership, the invitation or the team, by any path (application code,
-- generated CRUD, raw SQL). The application checks this before it writes; the triggers keep the
-- invariant when a path forgets to.
--
-- Only new and changed rows are checked. Existing rows are left as they are: list any that break
-- the rule with the queries in the upgrade note and correct them by hand. Nothing here rewrites,
-- expires or deletes a row. Safe to run again: every statement replaces what it created.
CREATE OR REPLACE FUNCTION "organization_role_binding"() RETURNS trigger AS $$
BEGIN
  IF NEW."roleId" IS NULL THEN
    RETURN NEW;
  END IF;
  -- The role row is share-locked until this transaction ends, so the role cannot move to another
  -- organization between this check and the write it guards.
  PERFORM 1 FROM "Role"
  WHERE "id" = NEW."roleId" AND "organizationId" = NEW."organizationId"
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The role does not belong to this organization' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "OrganizationMember_role_binding" ON "OrganizationMember";
CREATE TRIGGER "OrganizationMember_role_binding"
BEFORE INSERT OR UPDATE OF "roleId", "organizationId" ON "OrganizationMember"
FOR EACH ROW
EXECUTE FUNCTION "organization_role_binding"();

DROP TRIGGER IF EXISTS "Invite_role_binding" ON "Invite";
CREATE TRIGGER "Invite_role_binding"
BEFORE INSERT OR UPDATE OF "roleId", "organizationId" ON "Invite"
FOR EACH ROW
EXECUTE FUNCTION "organization_role_binding"();

-- A team member's role is a role of the team's organization.
CREATE OR REPLACE FUNCTION "team_member_role_binding"() RETURNS trigger AS $$
BEGIN
  -- Share-locks the role and the team for the same reason as above.
  PERFORM 1 FROM "Role" r
  JOIN "Team" t ON t."organizationId" = r."organizationId"
  WHERE r."id" = NEW."roleId" AND t."id" = NEW."teamId"
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The role does not belong to the organization of this team' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "TeamMember_role_binding" ON "TeamMember";
CREATE TRIGGER "TeamMember_role_binding"
BEFORE INSERT OR UPDATE OF "roleId", "teamId" ON "TeamMember"
FOR EACH ROW
EXECUTE FUNCTION "team_member_role_binding"();

-- The other side of the same rule: a role that is in use stays in its organization, and a team
-- that has members stays in its organization. Without this, moving the role (or the team) would
-- carry every membership, invitation and team membership that uses it across organizations.
-- Detaching is not moving: a role whose organization is cleared (which is what deleting the
-- organization does to its roles, ON DELETE SET NULL) is let through.
CREATE OR REPLACE FUNCTION "role_in_use_keeps_organization"() RETURNS trigger AS $$
BEGIN
  IF NEW."organizationId" IS NULL OR NEW."organizationId" IS NOT DISTINCT FROM OLD."organizationId" THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM "OrganizationMember" WHERE "roleId" = OLD."id")
     OR EXISTS (SELECT 1 FROM "Invite" WHERE "roleId" = OLD."id")
     OR EXISTS (SELECT 1 FROM "TeamMember" WHERE "roleId" = OLD."id") THEN
    RAISE EXCEPTION 'A role that members, invitations or team members use cannot move to another organization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "Role_in_use_keeps_organization" ON "Role";
CREATE TRIGGER "Role_in_use_keeps_organization"
BEFORE UPDATE OF "organizationId" ON "Role"
FOR EACH ROW
EXECUTE FUNCTION "role_in_use_keeps_organization"();

CREATE OR REPLACE FUNCTION "team_with_members_keeps_organization"() RETURNS trigger AS $$
BEGIN
  IF NEW."organizationId" IS NULL OR NEW."organizationId" IS NOT DISTINCT FROM OLD."organizationId" THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM "TeamMember" WHERE "teamId" = OLD."id") THEN
    RAISE EXCEPTION 'A team that has members cannot move to another organization'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "Team_with_members_keeps_organization" ON "Team";
CREATE TRIGGER "Team_with_members_keeps_organization"
BEFORE UPDATE OF "organizationId" ON "Team"
FOR EACH ROW
EXECUTE FUNCTION "team_with_members_keeps_organization"();

-- An invitation gets a random token from the database when the writer supplies none. The
-- application always supplies its own; this is for writers that cannot (the token is not a field of
-- any API input), so that such a row is created with a secret nobody was shown, not refused. Two
-- random UUIDs: 244 random bits from the server's strong random source, 64 hex characters like the
-- application's tokens.
ALTER TABLE "Invite"
  ALTER COLUMN "token" SET DEFAULT replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');

-- One membership per person per company. Better Auth checks this in code before
-- adding a member; the index makes the database refuse a duplicate as well, so
-- a person can never hold two different roles in the same company.
create unique index "member_organizationId_userId_uidx" on "member" ("organizationId", "userId");

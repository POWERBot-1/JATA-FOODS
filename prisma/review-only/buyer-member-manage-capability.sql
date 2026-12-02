-- REVIEW ONLY — do not apply to Railway production.
-- Adds a separately grantable staff capability for buyer organization lifecycle.
-- Apply only after owner authorization, migration review, backup and rollback planning.
ALTER TYPE "StaffCommerceCapability" ADD VALUE IF NOT EXISTS 'BUYER_MEMBER_MANAGE';

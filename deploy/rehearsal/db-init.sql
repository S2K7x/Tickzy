-- The same attributes as the default role of a Neon project: not a superuser.
CREATE ROLE tickzy_owner LOGIN PASSWORD 'rehearsal-owner-password' NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS;
CREATE DATABASE tickzy OWNER tickzy_owner;

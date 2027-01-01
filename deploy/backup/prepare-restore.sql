-- A dump holds no roles. Creates the ones Tickzy uses, as migrations 0001 and 0010 do, in an empty database.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tickzy_app') THEN
    CREATE ROLE tickzy_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tickzy_system') THEN
    CREATE ROLE tickzy_system NOLOGIN BYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT pg_has_role(current_user, 'tickzy_app', 'SET') THEN EXECUTE format('GRANT tickzy_app TO %I', current_user); END IF;
  IF NOT pg_has_role(current_user, 'tickzy_system', 'SET') THEN EXECUTE format('GRANT tickzy_system TO %I', current_user); END IF;
  EXECUTE format('GRANT CREATE ON DATABASE %I TO tickzy_app', current_database());
END $$;
GRANT CREATE ON SCHEMA public TO tickzy_app, tickzy_system;

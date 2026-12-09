#!/usr/bin/env bash
# Creates the local PostgreSQL role and the two databases the project needs.
# Run once:  sudo bash scripts/setup-local-db.sh
set -euo pipefail

ROLE="${LUB_DB_ROLE:-lub}"
PASSWORD="${LUB_DB_PASSWORD:-lub}"

run_psql() { sudo -u postgres psql -v ON_ERROR_STOP=1 -X -q "$@"; }

run_psql -c "DO \$\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
    CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}' CREATEDB;
  END IF;
END \$\$;"

for db in lub_dev lub_test; do
  if ! run_psql -tAc "SELECT 1 FROM pg_database WHERE datname = '${db}'" | grep -q 1; then
    run_psql -c "CREATE DATABASE ${db} OWNER ${ROLE};"
    echo "created ${db}"
  else
    echo "${db} already exists"
  fi
done

echo
echo "Done. DATABASE_URL=postgresql://${ROLE}:${PASSWORD}@localhost:5432/lub_dev"

#!/bin/sh
set -e

node wait-for.js
npx prisma migrate deploy
exec "$@"
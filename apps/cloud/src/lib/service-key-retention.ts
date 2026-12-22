/**
 * Days a service-key audit row is kept (James, 2026-12-22). The daily purge
 * (#lib/server/service-keys) deletes older rows and the Activity view states
 * this number. `/privacy` (apps/marketing) states it by hand;
 * service-keys.test.ts fails when the two differ.
 */
export const SERVICE_KEY_EVENT_RETENTION_DAYS = 90;

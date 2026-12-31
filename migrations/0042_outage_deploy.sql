-- Poslední nasazení před výpadkem (src/outage.ts), JSON. NULL = hub ho zatím nehledal.
ALTER TABLE alerts ADD COLUMN deploy TEXT;

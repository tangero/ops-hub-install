-- Adresa kontroly zdraví webu (ops.health_url v inventory.yml), čte ji konektor web.
ALTER TABLE projects ADD COLUMN health_url TEXT;

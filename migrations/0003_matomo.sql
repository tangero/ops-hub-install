-- Číslo webu v Matomu (ops.matomo_site_id v inventory.yml), čte ho konektor matomo. Web má buď GA4, nebo Matomo.
ALTER TABLE projects ADD COLUMN matomo_site_id TEXT;

-- Čemu u poskytovatelů web odpovídá. Slouží jen k přiřazení nákladů, na rozdíl od repo nezapíná hlídání zranitelností ani definic.
ALTER TABLE projects ADD COLUMN vercel_project TEXT;
ALTER TABLE projects ADD COLUMN cost_repo TEXT;

-- Skupiny webů. Výchozí skupinu určuje hlavní doména až při čtení, tady je jen to, co správce změnil.
-- Tabulky stojí mimo registr, synchronizace je proto nemůže přepsat.

-- Jméno skupiny. Skupina podle domény má id s tečkou (web.cz) a řádek až po přejmenování, ručně založená začíná g-.
CREATE TABLE site_groups (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 253),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60)
);

-- Ruční zařazení. NULL znamená, že správce web ze skupiny vyjmul. Web bez řádku se řídí doménou.
CREATE TABLE site_group_members (
  project_id TEXT PRIMARY KEY NOT NULL,
  group_id TEXT
);

-- Vyřazené ID se už nevrátí. Při pauze zařazení zůstává.
CREATE TRIGGER retire_group_member AFTER INSERT ON retired_projects
BEGIN
  DELETE FROM site_group_members WHERE project_id=NEW.project_id;
  DELETE FROM site_groups WHERE id LIKE 'g-%' AND instr(id,'.')=0
    AND NOT EXISTS (SELECT 1 FROM site_group_members m WHERE m.group_id=site_groups.id);
END;

-- Seznam webů pro hub nasazený bez souboru weby.yml (vstup src/button.ts).
-- Stejný tvar jako weby.yml, jen zapsaný jako JSON. Ostatní instalace tabulku nepoužívají.
-- Revize chrání před přepsáním změny z jiné otevřené karty.
CREATE TABLE site_list (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body, '$.weby') IS 'array'),
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

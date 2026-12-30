-- 1 = zdroj je vyjmenovaný v registru. Úklid po změně weby.yml smí smazat jen takový, ne zdroj, který web poslal sám.
ALTER TABLE sources ADD COLUMN declared INTEGER NOT NULL DEFAULT 0;

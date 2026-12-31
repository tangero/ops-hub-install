-- Poslední měsíc, za který Vercel po lhůtě vrátil prázdný výpis pro tento účet.
-- Nejde o cenu. Prázdný výpis nepatří jako nulová částka do costs.
ALTER TABLE sources ADD COLUMN empty_billing_period TEXT;

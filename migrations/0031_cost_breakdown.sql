-- Rozpis měsíční částky a datum, ke kterému poskytovatel vykázal spotřebu.
-- Starší součty zůstávají čitelné i bez rozpisu.
ALTER TABLE costs ADD COLUMN detail TEXT;

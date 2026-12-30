-- Společná lhůta mezi dávkami a čekání podle Retry-After konkrétního registru.
-- Neuchováváme dotazované domény ani obsah odpovědí.
CREATE TABLE rdap_windows (
  registry TEXT PRIMARY KEY,
  not_before TEXT NOT NULL
);

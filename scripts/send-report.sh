#!/usr/bin/env bash
# Zpráva z webu. Neúspěšné odeslání hlášení nesmí shodit vlastní úlohu.
set +x
set -u
skip_report() {
  printf 'Ops hub · zpráva nebyla odeslána (%s).\n' "$1" >&2
  exit 0
}
valid_id() {
  [[ "$1" =~ ^[a-z0-9][a-z0-9._:-]{0,79}$ ]]
}
origin=${OPS_HUB_URL:-}
token=${OPS_HUB_TOKEN:-}
unset OPS_HUB_TOKEN
project=${OPS_HUB_PROJECT:-}
source_id=${OPS_HUB_SOURCE:-}
check_id=${OPS_HUB_CHECK:-zaloha.hotova}
state=${OPS_HUB_STATE:-ok}
[[ "$origin" =~ ^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?/?$ ]] || skip_report "OPS_HUB_URL musí být adresa hubu s HTTPS"
[[ "$token" =~ ^[a-zA-Z0-9_-]{43}$ ]] || skip_report "ověř OPS_HUB_TOKEN"
valid_id "$project" && valid_id "$source_id" && valid_id "$check_id" || skip_report "ověř id projektu, zdroje a kontroly"
case "$state" in
  ok|warn|fail|unknown) ;;
  *) skip_report "ověř OPS_HUB_STATE" ;;
esac
# Vyber jen krátkou zprávu bez klíčů a osobních údajů. Uvozovky a konce řádků musí přežít JSON.
message=$(printf '%s' "${OPS_HUB_MESSAGE:-ukázkový report}" | tr '\n\r\t' '   ' | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g') || skip_report "formát zprávy"
# GNU date umí milisekundy, BSD date na macOS nikoli. I na stroji jen
# s přesností na sekundy hub rozliší několik různých kontrol ve stejném čase.
sent_at=$(date -u '+%Y-%m-%dT%H:%M:%S.%3NZ' 2>/dev/null) || sent_at=""
if [[ ! "$sent_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]]; then
  sent_at=$(perl -MTime::HiRes=gettimeofday -MPOSIX=strftime -e '
    my ($s, $us) = gettimeofday();
    printf "%s.%03dZ", strftime("%Y-%m-%dT%H:%M:%S",gmtime($s)), int($us/1000);
  ' 2>/dev/null) || sent_at=$(date -u +%Y-%m-%dT%H:%M:%SZ) || skip_report "čas odeslání"
fi
# Hlavička i tělo jdou přes deskriptory. Žádné tajné údaje mezi argumenty curl.
# -q musí být první, aby nastavení ~/.curlrc nemohlo vynutit přesměrování nebo výpis hlaviček.
result=$(curl -q -fsS -m 10 --proto '=https' --header @- --header "Content-Type: application/json" \
  --data-binary @/dev/fd/3 --output /dev/null --write-out '%{http_code}' \
  "${origin%/}/v1/report" <<<"Authorization: Bearer $token" 3<<JSON
{"schema":"ops-hub/report@1","project":"$project","source":"$source_id",
 "sent_at":"$sent_at",
 "checks":[{"id":"$check_id","state":"$state","message":"$message"}]}
JSON
) || skip_report "spojení nebo odpověď služby"
[[ "$result" = 202 ]] || skip_report "chybí potvrzení 202"
exit 0

"""Volitelná místní Ollama. Bez nástrojů, stahování modelů, přesměrování nebo předávání klíčů."""
import http.client
import json
import re


class Incomplete(ValueError):
    """Bez obsahu vstupu i odpovědi. Provozní měření smí zaznamenat jen druh chyby."""
    def __init__(self, reason):
        self.reason = reason
        super().__init__("Neúplný kontext nebo výsledek od Ollamy.")


def request(path, body=None):
    con = http.client.HTTPConnection("127.0.0.1", 11434, timeout=180)
    try:
        payload = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        con.request("POST" if payload else "GET", "/api/" + path, payload, {"Content-Type": "application/json"})
        response = con.getresponse()
        data = response.read(500001)
        if response.status != 200 or len(data) > 500000:
            raise ValueError(f"Ollama vrátila HTTP {response.status} nebo příliš velká data.")
        return json.loads(data)
    finally:
        con.close()


def local_model(name):
    if (not re.fullmatch(r"[a-zA-Z0-9._:/-]{1,120}", name) or "cloud" in name.lower()
            or ".." in name or "://" in name):
        raise ValueError("Vyber místní model.")
    for m in request("tags").get("models", []):
        if (m.get("name") == name and m.get("size", 0) > 10000000 and not m.get("remote_host")
                and not m.get("remote_model") and m.get("details", {}).get("format") in ("gguf", "safetensors")):
            info = request("show", {"model": name})
            if info.get("remote_host") or info.get("remote_model"):
                break
            return str(m["digest"])
    raise ValueError("Model není dostupný na tomto počítači. Nic se nestáhlo.")


def ask(name, instructions, data, schema, seed=1, limit=500):
    messages = [{"role": "system", "content": instructions},
                {"role": "user", "content": json.dumps(data, ensure_ascii=False)}]
    if len(json.dumps(messages, ensure_ascii=False).encode()) > 20500:
        raise ValueError("Podklady jsou příliš dlouhé. Vyber menší soubory.")
    result = request("chat", {"model": name, "messages": messages, "format": schema, "think": False,
                              "options": {"seed": seed, "temperature": 0.1, "num_predict": limit,
                                          "num_ctx": 8192}, "stream": False})
    if result.get("done_reason") == "length":
        raise Incomplete("limit")
    if result.get("prompt_eval_count", 0) >= 8192-limit:
        raise Incomplete("kontext")
    if not result.get("done") or result.get("done_reason") not in (None, "stop"):
        raise Incomplete("nedokonceno")
    return json.loads(result["message"]["content"])

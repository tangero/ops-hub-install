// Vstup pro kopii založenou tlačítkem Deploy to Cloudflare. Soubor weby.yml v ní není, seznam webů je v D1.
// Jeden vstup pro obojí nejde: Wrangler skončí chybou i u nepovinného importu chybějícího souboru.
import { createHub } from "./index";

export default createHub(null);

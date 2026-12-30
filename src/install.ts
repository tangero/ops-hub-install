// Vstup instalace: seznam webů je v souboru weby.yml a nasazuje se spolu s hubem.
import sites from "../weby.yml";
import { createHub } from "./index";

export default createHub(sites);

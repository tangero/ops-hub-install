"use strict";
// Tento formulář se vkládá do hubu i do veřejného webu. Žádné automatické přikládání kontextu.
(() => {
  const button = /** @type {HTMLButtonElement} */ (document.querySelector("[data-feedback]"));
  if (!button) return;
  const en = document.documentElement.lang === "en";
  const t = (cs, english) => en ? english : cs;
  const site = button.dataset.feedback === "web";
  const demo = button.dataset.feedback === "demo";
  const topics = {
    general:t("Ops hub obecně","Ops Hub in general"),
    install:t("Instalace a přihlášení","Installation and sign-in"),
    websites:t("Weby a měření","Sites and monitoring"),
    costs:t("Náklady","Costs"),
    alerts:t("Upozornění a souhrny","Alerts and digests"),
    other:t("Něco jiného","Something else"),
  };
  const labels = {
    bug: t("Chyba","Bug"),
    idea: t("Návrh funkce","Feature request"),
    security: t("Bezpečnost","Security"),
  };
  const copy = {
    bug: [t("Co nefunguje?","What went wrong?"),
      t("Co jsi udělal, co se stalo a co jsi čekal?", "What did you do, what happened and what did you expect?"),
      t("Po změně období zůstala v přehledu stejná čísla. Pomohlo až obnovení stránky.",
        "I changed the date range but the totals stayed the same until I refreshed the page.")],
    idea: [t("Co ti v hubu chybí?","What would you like to see?"),
      t("Popiš, co chceš udělat a jak by ti to pomohlo.", "Describe what you want to do and how it would help."),
      t("Hodilo by se mi seskupit weby podle zákazníka, abych mohl projít jeho projekty najednou.",
        "I’d like to group sites by client so that I can check all their projects at once.")],
    security: [t("Čeho sis všiml?","What did you notice?"),
      t("Stačí stručný popis rizika. Podrobnosti můžeme probrat soukromě.", "Describe the risk briefly. We can discuss the details privately."),
      t("Po odhlášení zůstala na obrazovce část přehledu. Týká se to mobilu.", "Part of my dashboard remained visible on my phone after sign-out.")],
  };
  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag
   */
  function node(tag, cls="", text="") {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }
  function show() {
    // Stav patří jen otevřenému dialogu. Kontaktní pole je do výslovné volby vypnuté.
    const d = node("dialog","fb");
    d.setAttribute("aria-labelledby","fb-head");
    d.lang = en ? "en" : "cs";
    const head = node("div","fb-head");
    const title = node("h2","",t("Napiš nám","Send feedback"));
    title.id = "fb-head";
    const closer = node("button","fb-x","×");
    closer.type="button";
    closer.setAttribute("aria-label",t("Zavřít","Close"));
    const caption = node("div");
    caption.append(node("span","fb-kicker","Ops hub"),title);
    head.append(caption,closer);
    const form = node("form","fb-form");
    form.noValidate = true;
    const types = node("fieldset","fb-types");
    types.append(node("legend","fb-off",t("Typ podnětu","Feedback type")));
    const text = node("textarea","fb-control");
    text.id="fb-text";
    text.maxLength=2000;
    text.minLength=10;
    text.required=true;
    text.rows=4;
    text.setAttribute("aria-describedby","fb-help fb-count");
    const what = node("label","fb-label");
    what.htmlFor=text.id;
    const counter = node("span","fb-count");
    counter.id="fb-count";
    const textBar=node("div","fb-row");
    textBar.append(what,counter);
    const tip = node("p","fb-hint");
    tip.id="fb-help";
    const info = node("p","fb-info");
    const error = node("p","fb-error");
    error.hidden=true;
    error.setAttribute("role","alert");
    error.tabIndex=-1;
    const send = node("button","fb-submit");
    send.type="submit";
    const visit = node("a","fb-visit",t("Podněty ostatních","Community requests"));
    visit.href = site ? (en ? "/en/podnety" : "/podnety?lang=cs") : "https://ops-hub.vibecoding.cz/podnety";
    visit.rel = "noopener noreferrer";
    visit.target = "_blank";
    if (demo || document.querySelector("[data-board]")) visit.hidden=true;
    let kind = "bug";
    let pending = false;
    const radios = [];
    function render() {
      const [label, hint, example] = copy[kind];
      what.textContent=label;
      tip.textContent=hint;
      text.placeholder=t("Například „","For example, “")+example+t("“","”");
      error.hidden=true;
      info.textContent = demo ? t("V ukázce se nic neodesílá.","Nothing is sent in the demo.") :
        (kind==="security"
          ? t("Bezpečnostní hlášení zůstane soukromé.","Security reports stay private.")
          : t("Zveřejnit můžeme jen ručně připravené shrnutí bez kontaktu.","Only a manually reviewed summary without contact details may be published."))+
        t(" Zpráva jde autorovi Ops hubu. Po 90 dnech ji smažeme. Vynech klíče, adresy webů i osobní údaje.",
          " The Ops Hub developer receives your message. We delete it after 90 days. Omit keys, site addresses and personal data.");
      send.textContent=demo ? t("Jen ukázka","Demo only") :
        kind==="idea" ? t("Odeslat návrh","Send request") : t("Odeslat hlášení","Send report");
    }
    for (const [value,name] of Object.entries(labels)) {
      const label=node("label");
      const radio=node("input");
      radio.type="radio";
      radio.name="fb-kind";
      radio.value=value;
      radio.checked=value===kind;
      radio.onchange=() => { if (radio.checked) {kind=value; render();} };
      label.append(radio,node("span","",name));
      types.append(label);
      radios.push(radio);
    }
    const topic = node("select","fb-control");
    topic.id="fb-topic";
    for (const [value,name] of Object.entries(topics)) topic.add(new Option(name,value));
    const area = node("label","fb-label",t("Čeho se to týká?","Which area?"));
    area.htmlFor=topic.id;
    const email = node("input","fb-control");
    email.id="fb-contact";
    email.type="email";
    email.autocomplete="email";
    email.placeholder=t("tvuj@email.cz","you@example.org");
    email.maxLength=254;
    email.required=true;
    const reply = node("input");
    reply.type="checkbox";
    const ask = node("label","fb-reply");
    ask.append(reply,node("span","",t("Chci přidat e-mail pro odpověď","Add an email address for a reply")));
    const contact=node("div","fb-contact");
    const who=node("label","fb-label",t("E-mail pro odpověď","Reply email"));
    who.htmlFor=email.id;
    contact.append(who,email,node("p","fb-hint",t("Zůstane soukromý a po 30 dnech se smaže.","It stays private and is deleted after 30 days.")));
    contact.hidden=email.disabled=true;
    reply.onchange=() => {
      contact.hidden=email.disabled=!reply.checked;
      if (reply.checked) email.focus();
      else email.value="";
    };
    const decoy=node("input","fb-off");
    decoy.autocomplete="off";
    decoy.name="website";
    decoy.tabIndex=-1;
    decoy.setAttribute("aria-hidden","true");
    const foot=node("div","fb-foot");
    foot.append(visit,send);
    const count=()=> { counter.textContent=text.value.length+" / 2 000"; };
    text.oninput=count;
    count();
    render();
    send.disabled=demo;
    form.append(types,area,topic,textBar,text,tip,ask,contact,decoy,info,error,foot);
    d.append(head,form);
    const close = () => { if (!pending) d.close(); };
    closer.onclick=close;
    d.oncancel=e=>{ if(pending)e.preventDefault(); };
    d.onclick=e=>{
      if(e.target!==d || text.value || email.value)return;
      const r=d.getBoundingClientRect();
      if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom)close();
    };
    d.onclose=()=>{ d.remove(); button.focus({preventScroll:true}); };
    function warn(message, element) {
      error.textContent=message;
      error.hidden=false;
      element.focus();
      error.scrollIntoView({block:"nearest"});
    }
    let request = crypto.randomUUID();
    // Po neurčité odpovědi opakujeme stejné odeslání. Úprava zprávy je nový pokus.
    form.addEventListener("input", () => { if (!pending) request = crypto.randomUUID(); });
    form.onsubmit=async e=>{
      e.preventDefault();
      if(pending || demo)return;
      const description=text.value.trim();
      if(description.length<10 || description.length>2000)
        return warn(t("Popis musí mít 10 až 2 000 znaků.","Write 10 to 2,000 characters."),text);
      if(reply.checked && (!email.validity.valid || !email.value.includes(".")))
        return warn(t("Zkontroluj e-mail pro odpověď.","Check the reply email address."),email);
      const data={kind,topic:topic.value,text:description,contact:reply.checked?email.value.trim():"",website:decoy.value,request};
      const controls=[...radios,send,topic,text,email,reply,closer];
      pending=true;
      controls.forEach(c=>c.disabled=true);
      form.setAttribute("aria-busy","true");
      error.hidden=true;
      send.textContent=t("Odesílám…","Sending…");
      try {
        let response;
        if(site) {
          const r=await fetch("/api/podnety",{
            method:"POST",headers:{"X-Ops-Hub":"1","Content-Type":"application/json"},
            body:JSON.stringify(data),credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",signal:AbortSignal.timeout(15000),
          });
          response=await r.json().catch(()=>null);
          if(r.status!==202)throw Object.assign(new Error(response?.error),{status:r.status});
        } else response=await api("/v1/feedback",data);
        if(response?.accepted!==true)throw new Error();
        const done=node("div","fb-done");
        title.textContent=t("Děkujeme za podnět","Thanks for your feedback");
        const confirm=node("button","fb-submit",t("Hotovo","Done"));
        confirm.onclick=close;
        done.append(node("p","",t("Zprávu jsme přijali do soukromé schránky Ops hubu.","Your message is in the private Ops Hub inbox.")),confirm);
        form.replaceWith(done);
        confirm.focus();
      } catch (issue) {
        render();
        const msg=issue?.status===429 ? t("Přišlo hodně zpráv. Zkus to později.","Too many reports. Try again later.") :
          issue?.message==="sensitive" ? t("Vynech adresy, kontakty a klíče. E-mail patří do samostatného pole.",
            "Remove addresses, contact details and keys. Use the separate reply field for email.") :
          issue?.message==="email" ? t("Zkontroluj e-mail pro odpověď.","Check the reply email address.") :
          [401,403].includes(issue?.status) ? t("Pro odeslání se nejprve přihlas do hubu.","Sign in to your hub to send this report.") :
          t("Přijetí zprávy se nepodařilo potvrdit. Text zůstal tady, zkus odeslání znovu.",
            "Delivery could not be confirmed. Your text is still here. Try again.");
        warn(msg,error);
      } finally {
        pending=false;
        controls.forEach(c=>c.disabled=false);
        email.disabled=!reply.checked;
        form.removeAttribute("aria-busy");
      }
    };
    document.body.append(d);
    d.showModal();
    text.focus({preventScroll:true});
  }
  button.addEventListener("click",show);
})();

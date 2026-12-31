"use strict";
// Jen osobní hub s výslovným oprávněním ze serveru. Obsah se neukládá v prohlížeči.
const showMailbox = (() => {
  const box = $("#mailbox");
  const count = box.querySelector("span");
  const url = "/v1/feedback/inbox";
  const labels = { new:"Nové", public:"Zveřejněné", closed:"Uzavřené" };
  const statuses = { open:"K posouzení", planned:"V plánu", working:"Řešíme", done:"Hotovo", declined:"Neplánujeme" };
  const kind = { bug:"Chyba", idea:"Návrh funkce", security:"Bezpečnost" };
  const topic = { general:"Obecně", install:"Instalace", websites:"Weby", security:"Bezpečnost", costs:"Náklady", alerts:"Upozornění", other:"Ostatní" };
  let modal = null, badge = 0;
  const setCount = n => { count.textContent=n>0?String(n):""; };
  const button = (text, fn, cls="mb-light") => {
    const b = el("button",{type:"button",class:cls},text);
    b.onclick=fn;
    return b;
  };
  function hide() {
    badge++;
    box.hidden=true;
    setCount(0);
    modal?.close();
    modal?.remove();
    modal=null;
  }
  window.addEventListener("pagehide",hide);

  function open() {
    if (box.hidden || modal) return;
    const d = el("dialog",{class:"fb mb","aria-labelledby":"mb-label"});
    modal=d;
    const header = el("div",{class:"fb-head"},el("div",{},el("span",{class:"fb-kicker"},"Soukromá schránka"),
      el("h2",{id:"mb-label"},"Podněty")));
    const close = button("×",()=>d.close(),"fb-x");
    close.setAttribute("aria-label","Zavřít schránku");
    header.append(close);
    const filters = el("div",{class:"mb-filters",role:"group","aria-label":"Stav podnětů"});
    const note = el("p",{class:"mb-note",role:"status"});
    const list = el("div",{class:"mb-list","aria-label":"Podněty",role:"group"});
    const detail = el("section",{class:"mb-detail",tabindex:"-1","aria-label":"Podrobnosti podnětu"});
    const columns=el("div",{class:"mb-columns"},list,detail);
    let filter="new", records=[], more=false, sequence=0, selected=0, busy=false, clearEmail=0;
    const tabs=[];
    const current=()=>modal===d && d.open;
    const forgetEmail=()=>{ window.clearTimeout(clearEmail); detail.querySelector(".mb-address")?.replaceChildren(); };
    const inform=(message="",failed=false)=>{
      note.textContent=message;
      note.classList.toggle("fb-error",failed);
      if(failed) note.scrollIntoView({block:"nearest"});
    };
    const failure=e=>{
      if(!current())return;
      if(e.status===401 || e.status===403){ hide(); return; }
      inform(e.message||"Schránka neodpovídá. Obnov seznam.",true);
    };
    function blocking(start) {
      busy=start;
      for(const section of [filters,columns]) section.inert=start;
      d.setAttribute("aria-busy",String(start));
    }
    function drawList(){
      list.replaceChildren();
      for (const row of records) {
        const date=new Date(row.created_at).toLocaleDateString("cs-CZ",{day:"numeric",month:"numeric",year:"numeric"});
        const label=el("span",{class:"mb-byline"},kind[row.kind]+" · "+date);
        const title=el("span",{class:"mb-subject"},row.title || row.message || "Původní text byl smazán");
        const item=button([label,title],()=>choose(row,true),"mb-item");
        item.dataset.id=String(row.id);
        list.append(item);
      }
      if(more) list.append(button("Další podněty",()=>read(true)));
      if(!records.length) list.append(el("p",{class:"fb-hint"},"V této složce zatím nic není."));
    }
    async function read(append=false,message=""){
      if(busy)return;
      const seq=++sequence;
      blocking(true);
      inform("Načítám…");
      if(!append){ forgetEmail(); detail.replaceChildren(); list.replaceChildren(); }
      try {
        const page=await api(url+"?filter="+filter+(append?"&before="+records.at(-1).id:""));
        if(!current() || sequence!==seq)return;
        records=append ? [...records,...page.items] : page.items;
        more=page.more;
        badge++;
        setCount(page.counts.new);
        for(const t of tabs){
          const id=t.dataset.filter;
          t.textContent=labels[id]+" ("+(page.counts[id]||0)+")";
          t.setAttribute("aria-pressed",String(id===filter));
        }
        drawList();
        if(records.length)choose(records.find(r=>r.id===selected)||records[0]);
        else detail.replaceChildren();
        inform(message);
      } catch(e) { failure(e); }
      finally { if(current() && sequence===seq)blocking(false); }
    }
    async function change(row,action,success,values={}){
      if(busy || selected!==row.id || !current())return;
      blocking(true);
      forgetEmail();
      inform("Ukládám…");
      try {
        await api(url,{id:row.id,revision:row.revision,action,confirmed:true,...values});
        if(!current())return;
        blocking(false);
        await read(false,success);
      } catch(e){ blocking(false); failure(e); }
    }
    function choose(row,focus=false){
      forgetEmail();
      selected=row.id;
      for(const item of list.querySelectorAll(".mb-item")){
        item.setAttribute("aria-pressed",String(item.dataset.id===String(row.id)));
      }
      const restricted=row.kind==="security"||row.topic==="security";
      const published=row.bucket==="public";
      const meta=el("h3",{},kind[row.kind]+" · "+topic[row.topic]);
      const message=el("p",{class:"mb-message",dir:"auto"},row.message||"Původní zpráva byla po 90 dnech odstraněna.");
      detail.replaceChildren(meta,message);
      const privateActions=el("div",{class:"mb-actions"});
      const confirmation=el("div",{class:"mb-confirm"});
      function ask(label,why,action,done){
        const accept=button(label,()=>change(row,action,done),"mb-light mb-danger");
        confirmation.replaceChildren(el("p",{},why),el("div",{class:"mb-actions"},accept,button("Zrušit",()=>confirmation.replaceChildren())));
        accept.focus();
      }
      if(row.has_contact){
        const address=el("span",{class:"mb-address",role:"status"});
        const reveal=button("Ukázat e-mail",async()=>{
          if(address.textContent){ conceal();return; }
          reveal.disabled=true;
          try {
            const result=await api(url,{id:row.id,revision:row.revision,action:"contact"});
            if(!current()||!address.isConnected||row.id!==selected)return;
            address.textContent=result.email;
            reveal.textContent="Skrýt e-mail";
            clearEmail=window.setTimeout(conceal,60000);
          } catch(e){ failure(e); }
          finally { reveal.disabled=false; }
        });
        function conceal(){ address.replaceChildren(); reveal.textContent="Ukázat e-mail"; }
        privateActions.append(reveal,button("Smazat e-mail",()=>ask("Smazat e-mail","Kontakt bude odstraněn. Zpráva zůstane ve schránce.","forget","Kontakt byl odstraněn.")),address);
      }
      if(published) privateActions.append(button("Stáhnout z webu",()=>ask("Stáhnout","Veřejné shrnutí se smaže. Zpráva se vrátí mezi nové podněty.","withdraw","Shrnutí bylo staženo z webu.")));
      else if(row.bucket==="closed") privateActions.append(button("Znovu otevřít",()=>change(row,"reopen","Podnět je mezi novými.")));
      else privateActions.append(button("Uzavřít",()=>ask("Uzavřít","Podnět přesuneš mezi uzavřené. Případný kontakt se smaže.","close","Podnět byl uzavřen.")));
      privateActions.append(button("Smazat podnět",()=>ask("Smazat podnět","Zmizí původní zpráva, kontakt i případné zveřejněné shrnutí.","delete","Podnět byl smazán."),"mb-light mb-danger"));
      detail.append(privateActions,confirmation);
      if (restricted) detail.append(el("p",{class:"fb-info"},"Bezpečnostní podněty zůstávají soukromé. Nelze je zveřejnit."));
      else if (row.bucket!=="closed") editorial(row);
      if(focus){
        inform();
        detail.focus({preventScroll:true});
        detail.scrollIntoView({block:"nearest"});
      }
    }
    function editorial(row){
      const section=el("div",{class:"mb-edit"});
      const published=row.bucket==="public";
      const heading=el("h3",{},published?"Veřejné shrnutí":"Připravit veřejné shrnutí");
      // Nikdy nekopírujeme původní zprávu ani kontakt do veřejných polí.
      const title=el("input",{class:"fb-control",id:"mb-title",required:"",minlength:"4",maxlength:"100",autocomplete:"off"});
      const summary=el("textarea",{class:"fb-control",rows:"3",id:"mb-summary",required:"",minlength:"10",maxlength:"600"});
      const status=el("select",{class:"fb-control",id:"mb-status"});
      for(const [id,label] of Object.entries(statuses))status.add(new Option(label,id));
      title.value=row.title??"";
      summary.value=row.summary??"";
      status.value=row.status??"open";
      const form=el("form",{class:"mb-form",autocomplete:"off"},
        el("p",{class:"fb-hint"},"Napiš vlastními slovy, co se dá zlepšit. Vynech jména, kontakty, adresy a údaje z provozu."),
        el("label",{class:"fb-label",for:title.id},"Název"),title,
        el("label",{class:"fb-label",for:summary.id},"Shrnutí"),summary,
        el("label",{class:"fb-label",for:status.id},"Stav"),status,el("button",{type:"submit",class:"fb-submit"},"Zobrazit náhled"));
      form.onsubmit=e=>{
        e.preventDefault();
        inform();
        const values={title:title.value.trim(),summary:summary.value.trim(),status:status.value};
        if(values.title.length<4||values.summary.length<10){
          inform("Název musí mít alespoň 4 znaky, shrnutí alespoň 10.",true);return;
        }
        const check=el("input",{type:"checkbox"});
        const save=button(published?"Uložit na web":"Zveřejnit na webu",()=>{if(check.checked)change(row,"publish","Shrnutí bylo zveřejněno.",values);},"fb-submit");
        save.disabled=true;
        check.onchange=()=>{save.disabled=!check.checked;};
        const back=button("Upravit",()=>{section.replaceChildren(heading,form); title.focus();});
        section.replaceChildren(el("h3",{},"Náhled před zveřejněním"),
          el("div",{class:"mb-preview"},el("p",{class:"mb-byline"},kind[row.kind]+" · "+topic[row.topic]+" · "+statuses[values.status]),
            el("strong",{},values.title),el("p",{},values.summary)),
          el("label",{class:"fb-reply"},check,el("span",{},"Schvaluji zveřejnění. Text je bez kontaktů, osobních a provozních údajů.")),
          el("div",{class:"mb-actions"},back,save));
        check.focus();
      };
      section.append(heading,form);
      detail.append(section);
    }
    for (const [id,label] of Object.entries(labels)){
      const b=button(label,()=>{ if(busy)return; filter=id; selected=0; read(); });
      b.dataset.filter=id;
      tabs.push(b); filters.append(b);
    }
    filters.append(button("Obnovit",()=>read()));
    d.append(header,filters,note,columns);
    d.onclose=()=>{
      forgetEmail();
      d.replaceChildren();
      d.remove();
      records=[];
      if(modal===d)modal=null;
      if(!box.hidden)box.focus();
    };
    document.body.append(d);
    d.showModal();
    read();
  }
  box.addEventListener("click",open);
  return function(enabled){
    if(!enabled){hide();return;}
    box.hidden=false;
    const current=++badge;
    api(url+"?filter=count").then(({count:n})=>{ if(badge===current)setCount(n); })
      .catch(e=>{ if(badge===current && [401,403].includes(e.status))hide(); });
  };
})();

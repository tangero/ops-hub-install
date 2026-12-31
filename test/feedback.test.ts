import { describe,it,expect,afterEach,vi } from "vitest";
import { FEEDBACK_URL, parseSubmission, submitFeedback, manageFeedback } from "../src/feedback";
import type { Env } from "../src/types";

const env={READ_TOKEN:"r".repeat(48),CF_TOKEN:"syntetickyZkusebniKlic",HUB_URL:"https://klient.invalid/"} as Env;
const sample={kind:"bug",topic:"alerts",text:"Ve výpisu chybí údaje.\nCo s tím?",contact:"pokus@example.org",request:crypto.randomUUID()};
const send=(patch={},headers={},context=env)=>submitFeedback(new Request(env.HUB_URL+"v1/feedback?site=soukroma",
  {method:"POST",headers:{origin:"https://klient.invalid",authorization:"Bearer "+env.READ_TOKEN,
    "Cf-Access-Jwt-Assertion":"cizi","X-Ops-Hub":"1",cookie:"session=soukroma",referer:env.HUB_URL+"soukroma",
    "Content-Type":"application/json","User-Agent":"Navstevnik",...headers},
    body:JSON.stringify({...sample,website:"",...patch})}),context);

afterEach(()=>vi.unstubAllGlobals());
describe("Podněty z vlastní instalace",()=>{
  it("posílá jen ručně vyplněné údaje na jedinou adresu, vrací potvrzení bez obsahu",async()=>{
    const post=vi.fn(async()=>Response.json({accepted:true,extra:"soukr. příloha"},{status:202}));
    vi.stubGlobal("fetch",post);
    const res=await send();
    expect(res.status).toBe(202);
    expect(await res.json()).toStrictEqual({accepted:true});
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(FEEDBACK_URL,{method:"POST",redirect:"error",signal:expect.any(AbortSignal),
      headers:{"Content-Type":"application/json","X-Ops-Hub":"1"},body:JSON.stringify(sample)});
  });
  it("bez přístupu nebo potvrzení přímo v hubu neodešle žádná data",async()=>{
    const post=vi.fn(); vi.stubGlobal("fetch",post);
    for(const headers of [{authorization:""},{origin:"https://jinde.invalid"},{"X-Ops-Hub":"0"},{"Content-Type":"text/plain"}])
      expect((await send({},headers)).status).toBe(403);
    expect((await send({text:"Ukázka "+env.CF_TOKEN})).status).toBe(400);
    expect((await send({contact:env.CF_TOKEN+"@example.org"})).status).toBe(400);
    expect((await send({text:"a".repeat(12000)})).status).toBe(413);
    expect(post).not.toHaveBeenCalled();
  });
  it("pozná přístupové údaje a kontakty ve zprávě, odmítne cizí pole",()=>{
    for(const text of ["Zde je adresa https://site.invalid/tajny","Zpráva s e-mailem a@example.org",
      "Text s klíčem Bearer zkusebni","Krátké","Zpráva s cookie: priklad","A".repeat(2100)])
      expect(parseSubmission({...sample,text})).toHaveProperty("error");
    for(const change of [{contact:"adresa"},{contact:2},{contact:"a@b.c\r\nX: bad"},{website:"adresa"},{url:"priklad"},{topic:false},
      {kind:"all"},{request:"a"},{email:"a@b.cz"},{screenshot:"soubor"},{status:"open"},{id:15}])
      expect(parseSubmission({...sample,...change})).toHaveProperty("error");
    expect(parseSubmission({...sample,contact:undefined})).toEqual({...sample,contact:""});
    expect(parseSubmission({...sample,contact:"host+test@example.com"})).toHaveProperty("contact","host+test@example.com");
  });
  it("nepřijme falešné potvrzení ani neukáže obsah odpovědi v chybě",async()=>{
    for(const status of [202,200,302,429,500]){
      vi.stubGlobal("fetch",async()=>Response.json({accepted:"ano",error:"cizí text"},{status}));
      const response=await send();
      expect(response.status).toBe(status===429?429:503);
      expect(await response.text()).not.toContain("cizí");
    }
    vi.stubGlobal("fetch",async()=>{throw new Error("soukromá odpověď");});
    expect((await send()).status).toBe(503);
  });
  it("ani čtecí a zápisové klíče a instalace bez vlastní vazby nemají přístup do schránky",async()=>{
    const req=new Request("https://klient.invalid/v1/feedback/inbox",{headers:{authorization:"Bearer "+env.READ_TOKEN,
      "Cf-Access-Jwt-Assertion":"neplatny"}});
    const inbox=vi.fn();
    for(const context of [env,{...env,ACCESS_OWNER_ONLY:"1",FEEDBACK_ADMIN:{inbox,update:vi.fn()}},
      {...env,ACCESS_OWNER_ONLY:"1",WRITE_TOKEN:env.READ_TOKEN,FEEDBACK_ADMIN:{inbox,update:vi.fn()}}]){
      expect((await manageFeedback(req,context)).status).toBe(403);
    }
    expect(inbox).not.toHaveBeenCalled();
  });
});
